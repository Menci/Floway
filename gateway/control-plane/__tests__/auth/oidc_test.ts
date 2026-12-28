import { inspect } from 'node:util';

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { readOidcConfig } from '../../src/auth/oidc/config.ts';
import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { getFetch, initEnv, initFetch } from '@floway-dev/platform';

const ORIGIN = 'https://floway.example.com';
const CLIENT_ID = 'floway-client';
const CLIENT_SECRET = 'client-secret';
const CODE = 'authorization-code';
const ACCESS_TOKEN = 'access-token';

const originalFetch = getFetch();
const signingKey = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const publishedKey = { ...await crypto.subtle.exportKey('jwk', signingKey.publicKey), kid: 'key-1', alg: 'ES256', use: 'sig' };
const base64url = (value: string | Uint8Array): string => Buffer.from(value).toString('base64url');

// Another one for every test, since the gateway remembers a provider's metadata.
let issuer = '';
let issuers = 0;
let logged: string[];

beforeEach(() => {
  issuer = `https://sso.example.com/${++issuers}/`;
  logged = [];
  vi.spyOn(console, 'error').mockImplementation((...values) => { logged.push(...values.map(value => inspect(value, { depth: Infinity, showHidden: true }))); });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  initEnv(() => '');
  initFetch(originalFetch);
});

interface Misbehavior {
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  corruptSignature?: boolean;
  answer?: (path: string) => Response | undefined;
}

const setup = async (env: Record<string, string> = {}) => {
  const { repo, adminSession } = await setupAppTest();
  const group = await repo.groups.create('Members', 120);
  initEnv(name => ({
    ADMIN_KEY: 'admin-test-key',
    OIDC_ENABLED: 'true',
    OIDC_PROVIDER_NAME: 'Authentik',
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: CLIENT_SECRET,
    OIDC_PUBLIC_ORIGIN: ORIGIN,
    OIDC_DEFAULT_GROUP: 'members',
    ...env,
  } as Record<string, string>)[name]);

  let authorization = new URLSearchParams();
  let provider: Misbehavior = {};
  const requested: string[] = [];
  const idToken = async () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: CLIENT_ID, iat: now, exp: now + 300, nonce: authorization.get('nonce'), sub: 'alice-subject', preferred_username: 'alice', ...provider.claims };
    const signed = `${base64url(JSON.stringify({ alg: 'ES256', kid: 'key-1', ...provider.header }))}.${base64url(JSON.stringify(claims))}`;
    const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey.privateKey, new TextEncoder().encode(signed)));
    if (provider.corruptSignature) signature[0]! ^= 0xff;
    return `${signed}.${base64url(signature)}`;
  };
  initFetch(async (url, init) => {
    const path = new URL(url).pathname;
    requested.push(path);
    const answer = provider.answer?.(path);
    if (answer) return answer;
    if (path.endsWith('/openid-configuration')) {
      return Response.json({
        issuer,
        authorization_endpoint: 'https://sso.example.com/authorize',
        token_endpoint: 'https://sso.example.com/token',
        jwks_uri: 'https://sso.example.com/jwks',
        id_token_signing_alg_values_supported: ['ES256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
      });
    }
    if (path === '/jwks') return Response.json({ keys: [publishedKey] });
    const body = init.body as URLSearchParams;
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.get('code_verifier')!))));
    if (challenge !== authorization.get('code_challenge') || body.get('redirect_uri') !== authorization.get('redirect_uri')) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    return Response.json({ access_token: ACCESS_TOKEN, token_type: 'Bearer', id_token: await idToken() });
  });

  const start = async () => {
    const response = await requestApp('/auth/oidc/start', {});
    authorization = new URL(response.headers.get('location')!).searchParams;
    return { state: authorization.get('state')!, cookie: response.headers.getSetCookie()[0]!.split(';')[0]! };
  };
  const complete = async (callback: Record<string, string>, headers: Record<string, string>) => {
    const response = await requestApp('/auth/oidc/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
      body: JSON.stringify({ callback: `?${new URLSearchParams(callback)}` }),
    });
    return { status: response.status, cookies: response.headers.getSetCookie(), body: await response.json() as { token: string; code?: string; user: { id: number; username: string; hasExternalIdentity: boolean } } };
  };
  const signIn = async (misbehavior: Misbehavior = {}) => {
    const { state, cookie } = await start();
    provider = misbehavior;
    const result = await complete({ code: CODE, state }, { cookie });
    provider = {};
    return result;
  };
  return { repo, adminSession, group, requested, start, complete, signIn, misbehave: (next: Misbehavior) => { provider = next; }, authorization: () => authorization };
};

test('starting sends the browser to the provider and seals the attempt in a strict cookie', async () => {
  await setup();
  const response = await requestApp('/auth/oidc/start', {});
  const location = new URL(response.headers.get('location')!);
  expect(location.origin + location.pathname).toBe('https://sso.example.com/authorize');
  expect(Object.fromEntries(location.searchParams)).toEqual({
    client_id: CLIENT_ID,
    redirect_uri: `${ORIGIN}/login/callback`,
    response_type: 'code',
    scope: 'openid profile',
    state: expect.any(String),
    nonce: expect.any(String),
    code_challenge: expect.any(String),
    code_challenge_method: 'S256',
  });
  const [cookie] = response.headers.getSetCookie();
  expect(cookie).toMatch(/^__Host-floway_sign_in_/);
  expect(cookie!.split('; ').slice(1).toSorted()).toEqual(['HttpOnly', 'Max-Age=600', 'Path=/', 'SameSite=Strict', 'Secure']);
});

test('the first sign-in creates an ordinary user in the default group, and later ones return to it', async () => {
  const { repo, group, signIn } = await setup({ OIDC_SESSION_TTL_HOURS: '2' });
  vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
  const first = await signIn();
  const { id } = first.body.user;
  expect(first.cookies).toEqual([expect.stringMatching(/^__Host-floway_sign_in_[^=]+=;.*Max-Age=0/)]);
  expect(first.body.user).toMatchObject({ username: 'alice', isAdmin: false, hasExternalIdentity: true });
  expect((await repo.sessions.getByIdAndTouch(first.body.token))!.expiresAt).toBe('2026-06-01T02:00:00.000Z');
  expect(await repo.groups.listIdsByUserId(id)).toEqual([group.id]);

  expect((await signIn({ claims: { preferred_username: 'renamed' } })).body.user).toMatchObject({ id, username: 'alice' });
  expect(await repo.apiKeys.listByUserId(id)).toHaveLength(1);
});

test('losing the race of two first sign-ins returns the user the other one created', async () => {
  const { repo, signIn } = await setup();
  const winner = await signIn();
  vi.spyOn(repo.externalIdentities, 'find').mockResolvedValueOnce(null);
  expect((await signIn()).body.user.id).toBe(winner.body.user.id);
});

test('a provider username that is taken never leads to the existing user', async () => {
  const { repo, signIn } = await setup();
  const admin = (await repo.users.getById(1))!;
  expect((await signIn({ claims: { preferred_username: admin.username } })).body.user.username).toBe(`${admin.username}-2`);
  expect(await repo.externalIdentities.getByUserId(1)).toBeNull();
});

test.each([['alice@example.com', 'alice-example.com'], ['张三', 'sso-user'], ['x'.repeat(80), 'x'.repeat(64)]])('the provider username %s becomes %s', async (preferred, username) => {
  const { signIn } = await setup();
  expect((await signIn({ claims: { preferred_username: preferred } })).body.user.username).toBe(username);
});

test('a deleted user is refused until an administrator releases the account, and then starts over', async () => {
  const { adminSession, signIn } = await setup();
  const { id } = (await signIn()).body.user;
  const remove = (path: string) => requestApp(path, { method: 'DELETE', headers: { 'x-floway-session': adminSession } });
  await remove(`/api/users/${id}`);
  expect(await signIn()).toMatchObject({ status: 403, body: { code: 'account_removed' } });
  await remove(`/api/users/${id}/external-identity`);
  expect((await signIn()).body.user.id).not.toBe(id);
});

test('only the browser that started an attempt can finish it, from the dashboard and in time', async () => {
  const { start, complete } = await setup();
  vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
  const { state, cookie } = await start();
  const callback = { code: CODE, state };
  expect(await complete(callback, {})).toMatchObject({ status: 400, body: { code: 'expired' } });
  expect(await complete(callback, { cookie: `${cookie.slice(0, -4)}AAAA` })).toMatchObject({ status: 400, body: { code: 'expired' } });
  expect(await complete(callback, { cookie, origin: 'https://evil.example.com' })).toMatchObject({ status: 403, body: { code: 'rejected' } });
  vi.setSystemTime(new Date('2026-06-01T00:10:00Z'));
  expect(await complete(callback, { cookie })).toMatchObject({ status: 400, body: { code: 'expired' } });
});

const tokenAnswer = (body: string, init: ResponseInit) => (path: string) => path === '/token' ? new Response(body, { ...init, headers: { 'content-type': 'application/json', ...init.headers } }) : undefined;

// The log line is compared up to its cause, which a deployed Worker drops.
test.each<[string, Misbehavior, number, string, string]>([
  ['another nonce', { claims: { nonce: 'other-nonce' } }, 403, 'rejected', 'unexpected ID Token "nonce" claim value'],
  ['another audience', { claims: { aud: 'other-client' } }, 403, 'rejected', 'unexpected JWT "aud" (audience) claim value {"expected":"floway-client","actual":"other-client"}'],
  ['another algorithm', { header: { alg: 'HS256' } }, 403, 'rejected', 'unexpected JWT "alg" header parameter {"expected":["ES256"],"alg":"HS256","kid":"key-1"}'],
  ['a bad signature', { corruptSignature: true }, 403, 'rejected', 'JWT signature verification failed'],
  ['an empty subject', { claims: { sub: '' } }, 403, 'rejected', 'the ID token has an empty subject'],
  ['a body that is not JSON', { answer: tokenAnswer(`{"access_token":"${ACCESS_TOKEN}`, {}) }, 403, 'rejected', 'failed to parse "response" body as JSON'],
  ['a refused client', { answer: tokenAnswer(`{"error":"invalid_client","error_description":"Not ${CLIENT_SECRET}"}`, { status: 400 }) }, 500, 'misconfigured', 'server responded with an error in the response body {"status":400,"error":"invalid_client","error_description":"Not [redacted]"}'],
  ['a challenged client', { answer: tokenAnswer('{"error":"invalid_client"}', { status: 401, headers: { 'www-authenticate': 'Basic realm="sso"' } }) }, 500, 'misconfigured', 'server responded with a challenge in the WWW-Authenticate HTTP Header {"status":401,"error":"invalid_client"}'],
  ['an outage', { answer: tokenAnswer('', { status: 503 }) }, 502, 'provider_unavailable', 'https://sso.example.com answered 503'],
])('%s ends sign-in, with the reason and nothing confidential in the log', async (_case, misbehavior, status, code, reason) => {
  const { repo, signIn, authorization } = await setup();
  expect(await signIn(misbehavior)).toMatchObject({ status, body: { code } });
  expect(await repo.externalIdentities.listAll()).toEqual([]);
  expect(logged.join('\n').split('\n')).toContain(`SignInFailure: ${reason}`);
  for (const secret of [CLIENT_SECRET, CODE, ACCESS_TOKEN, 'alice', authorization().get('state')!, authorization().get('nonce')!]) expect(logged.join('\n')).not.toContain(secret);
});

test.each<[string, () => Response, string, string]>([
  ['another issuer', () => Response.json({ issuer: 'https://sso.example.com/' }), 'misconfigured', '"response" body "issuer" property does not match the expected value'],
  ['no metadata', () => new Response(null, { status: 404 }), 'misconfigured', '(unexpected HTTP status code) {"status":404,"content_type":null}'],
  ['an unreachable provider', () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('bad response'), { data: ACCESS_TOKEN }) }); }, 'provider_unavailable', 'request to https://sso.example.com failed: fetch failed: bad response'],
])('starting with %s returns to the sign-in page', async (_case, answer, code, reason) => {
  const { misbehave } = await setup();
  misbehave({ answer });
  expect((await requestApp('/auth/oidc/start', {})).headers.get('location')).toBe(`${ORIGIN}/?sso_error=${code}`);
  expect(logged.join('\n')).toContain(reason);
  expect(logged.join('\n')).not.toContain(ACCESS_TOKEN);
});

test.each([['access_denied', 400, 'cancelled', 0], ['temporarily_unavailable', 502, 'provider_unavailable', 1], ['invalid_scope', 500, 'misconfigured', 1]])('the provider answering %s is reported by code', async (error, status, code, lines) => {
  const { start, complete } = await setup();
  const { state, cookie } = await start();
  expect(await complete({ error, state }, { cookie })).toMatchObject({ status, body: { code } });
  expect(logged.filter(line => line.startsWith('SignInFailure'))).toHaveLength(lines);
});

test('provider metadata is reused for five minutes, or until a sign-in fails', async () => {
  const { requested, signIn } = await setup();
  vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
  const reads = () => requested.filter(path => path.endsWith('/openid-configuration')).length;
  await signIn();
  await signIn();
  expect(reads()).toBe(1);
  await signIn({ corruptSignature: true });
  await signIn();
  expect(reads()).toBe(2);
  vi.setSystemTime(new Date('2026-06-01T00:05:00Z'));
  await signIn();
  expect(reads()).toBe(3);
});

const siteSettings = async () => await (await requestApp('/api/site-settings', {})).json();

test('sign-in is off unless it is enabled', async () => {
  await setup({ OIDC_ENABLED: '' });
  expect(await siteSettings()).toEqual({ site_name: null, single_sign_on: null });
  expect((await requestApp('/auth/oidc/start', {})).status).toBe(404);
});

test('broken settings leave the public settings readable and are reported by following the button', async () => {
  await setup({ OIDC_ISSUER: '' });
  expect(await siteSettings()).toEqual({ site_name: null, single_sign_on: { provider_name: 'Authentik', start_url: '/auth/oidc/start' } });
  expect((await requestApp('/auth/oidc/start', {})).headers.get('location')).toBe('/?sso_error=misconfigured');
  expect(logged.join('\n')).toContain('OIDC_ENABLED=true requires OIDC_ISSUER');
});

test.each([
  ['OIDC_ISSUER', 'http://sso.example.com/'],
  ['OIDC_PUBLIC_ORIGIN', `${ORIGIN}/login/callback`],
  ['OIDC_SCOPES', 'profile'],
  ['OIDC_SESSION_TTL_HOURS', '-1'],
])('%s=%s is refused', async (name, value) => {
  await setup({ [name]: value });
  expect(readOidcConfig).toThrow(name);
});

test('a missing default group is reported when a new person signs in', async () => {
  const { signIn } = await setup({ OIDC_DEFAULT_GROUP: 'Nobody' });
  expect(await signIn()).toMatchObject({ status: 500, body: { code: 'misconfigured' } });
  expect(logged.join('\n')).toContain('OIDC_DEFAULT_GROUP names "Nobody"');
});
