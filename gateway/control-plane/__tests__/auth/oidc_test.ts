import { inspect } from 'node:util';

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { requestApp, setupAppTest } from '../test-utils/app.ts';
import type { SingleSignOnSettings } from '@floway-dev/gateway-repo';
import { getFetch, initFetch } from '@floway-dev/platform';

const ORIGIN = 'https://floway.example.com';
const CLIENT_ID = 'floway-client';
const CLIENT_SECRET = 'client-secret';
const CODE = 'authorization-code';
// Short enough for a JSON parse error to quote it whole.
const ACCESS_TOKEN = 'at-secret';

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
  initFetch(originalFetch);
});

interface Misbehavior {
  claims?: Record<string, unknown>;
  corruptSignature?: boolean;
  answer?: (path: string) => Response | undefined;
}

const setup = async (settings: Partial<SingleSignOnSettings> = {}, publicOrigin: string | null = ORIGIN) => {
  const { repo, adminSession } = await setupAppTest();
  await repo.siteSettings.save({ siteName: null, publicOrigin, offloadLargeRequestFields: null });
  const group = await repo.groups.create('Members', 120);
  const secondaryGroup = await repo.groups.create('Engineering', 210);
  await repo.singleSignOn.save({
    enabled: true,
    providerName: 'Authentik',
    issuer,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    scopes: 'openid profile email',
    defaultGroupIds: [group.id, secondaryGroup.id],
    sessionTtlHours: 168,
    ...settings,
  });

  let authorization = new URLSearchParams();
  let provider: Misbehavior = {};
  const requested: string[] = [];
  const idToken = async () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: CLIENT_ID, iat: now, exp: now + 300, nonce: authorization.get('nonce'), sub: 'alice-subject', preferred_username: 'alice', ...provider.claims };
    const signed = `${base64url(JSON.stringify({ alg: 'ES256', kid: 'key-1' }))}.${base64url(JSON.stringify(claims))}`;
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

  const start = async (returnTo?: string) => {
    const query = returnTo === undefined ? '' : `?return_to=${encodeURIComponent(returnTo)}`;
    const response = await requestApp(`/auth/oidc/start${query}`, {});
    authorization = new URL(response.headers.get('location')!).searchParams;
    return { state: authorization.get('state')!, cookie: response.headers.getSetCookie()[0]!.split(';')[0]! };
  };
  const complete = async (callback: Record<string, string>, headers: Record<string, string>) => {
    const response = await requestApp('/auth/oidc/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
      body: JSON.stringify({ callback: `?${new URLSearchParams(callback)}` }),
    });
    return { status: response.status, cookies: response.headers.getSetCookie(), body: await response.json() as { token: string; code?: string; returnTo: string | null; user: { id: number; username: string; email: string | null; hasExternalIdentity: boolean } } };
  };
  const signIn = async (misbehavior: Misbehavior = {}, returnTo?: string) => {
    const { state, cookie } = await start(returnTo);
    provider = misbehavior;
    const result = await complete({ code: CODE, state }, { cookie });
    provider = {};
    return result;
  };
  return { repo, adminSession, group, secondaryGroup, requested, start, complete, signIn, misbehave: (next: Misbehavior) => { provider = next; }, authorization: () => authorization };
};

test.each([
  [ORIGIN, /^__Host-floway_sign_in_/, ['HttpOnly', 'Max-Age=600', 'Path=/', 'SameSite=Strict', 'Secure']],
  ['http://127.0.0.1:5174', /^floway_sign_in_/, ['HttpOnly', 'Max-Age=600', 'Path=/', 'SameSite=Strict']],
])('starting from %s sends the browser to the provider and seals the attempt in a strict cookie', async (origin, name, attributes) => {
  await setup({}, origin);
  const response = await requestApp('/auth/oidc/start', {});
  const location = new URL(response.headers.get('location')!);
  expect(location.origin + location.pathname).toBe('https://sso.example.com/authorize');
  expect(Object.fromEntries(location.searchParams)).toEqual({
    client_id: CLIENT_ID,
    redirect_uri: `${origin}/login/callback`,
    response_type: 'code',
    scope: 'openid profile email',
    state: expect.any(String),
    nonce: expect.any(String),
    code_challenge: expect.any(String),
    code_challenge_method: 'S256',
  });
  const [cookie] = response.headers.getSetCookie();
  expect(cookie).toMatch(name);
  expect(cookie!.split('; ').slice(1).toSorted()).toEqual(attributes);
});

test('the first sign-in creates an ordinary user in the default groups, and later ones return to it', async () => {
  const { repo, group, secondaryGroup, signIn } = await setup({ sessionTtlHours: 2 });
  vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
  const first = await signIn({ claims: { email: '  Alice@Example.COM  ' } });
  const { id } = first.body.user;
  expect(first.cookies).toEqual([expect.stringMatching(/^__Host-floway_sign_in_[^=]+=;.*Max-Age=0/)]);
  expect(first.body.user).toMatchObject({ username: 'alice', email: 'alice@example.com', isAdmin: false, hasExternalIdentity: true });
  expect((await repo.sessions.getByIdAndTouch(first.body.token))!.expiresAt).toBe('2026-06-01T02:00:00.000Z');
  expect(await repo.groups.listIdsByUserId(id)).toEqual([group.id, secondaryGroup.id]);
  const initialIdentity = (await repo.externalIdentities.getByUserId(id))!;
  expect(initialIdentity.idTokenClaims).toMatchObject({ iss: issuer, sub: 'alice-subject', preferred_username: 'alice', email: '  Alice@Example.COM  ' });
  expect(JSON.stringify(initialIdentity)).not.toContain(ACCESS_TOKEN);

  expect((await signIn({ claims: { preferred_username: 'renamed', email: 'renamed@example.com' } })).body.user).toMatchObject({ id, username: 'alice', email: 'alice@example.com' });
  expect(await repo.externalIdentities.getByUserId(id)).toMatchObject({
    providerUsername: 'renamed',
    idTokenClaims: expect.objectContaining({ preferred_username: 'renamed', email: 'renamed@example.com' }),
  });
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

test.each([['张三', 'sso-user'], ['x'.repeat(80), 'x'.repeat(64)]])('the provider username %s becomes %s', async (preferred, username) => {
  const { signIn } = await setup();
  expect((await signIn({ claims: { preferred_username: preferred } })).body.user.username).toBe(username);
});

test('falls back to email when preferred_username is absent', async () => {
  const { repo, signIn } = await setup();
  const signedIn = await signIn({ claims: { preferred_username: undefined, email: 'alice@example.com' } });
  expect(signedIn.body.user).toMatchObject({ username: 'alice-example.com', email: 'alice@example.com' });
  expect(await repo.externalIdentities.getByUserId(signedIn.body.user.id)).toMatchObject({ providerUsername: 'alice@example.com' });
});

test('extracts email from email claim first, falls back to valid preferred_username, and drops conflicting or invalid emails', async () => {
  const { repo, signIn } = await setup();

  const fromPreferred = await signIn({ claims: { sub: 'sub-upn', preferred_username: 'UPN@Contoso.com', email: 'not-an-email' } });
  expect(fromPreferred.body.user).toMatchObject({ username: 'UPN-Contoso.com', email: 'upn@contoso.com' });

  const emailPreferredOverUpn = await signIn({ claims: { sub: 'sub-both', preferred_username: 'upn@contoso.onmicrosoft.com', email: 'real@company.com' } });
  expect(emailPreferredOverUpn.body.user).toMatchObject({ username: 'upn-contoso.onmicrosoft.com', email: 'real@company.com' });

  const nonEmail = await signIn({ claims: { sub: 'sub-plain', preferred_username: 'plain-user', email: 'not-an-email' } });
  expect(nonEmail.body.user).toMatchObject({ username: 'plain-user', email: null });

  const admin = (await repo.users.getById(1))!;
  await repo.users.save({ ...admin, email: 'taken@example.com' });
  const colliding = await signIn({ claims: { sub: 'sub-taken', preferred_username: 'fresh-user', email: 'TAKEN@example.com' } });
  expect(colliding.body.user).toMatchObject({ username: 'fresh-user', email: null });
  expect((await repo.users.getById(1))!.email).toBe('taken@example.com');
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

test.each<[string, Misbehavior, number, string]>([
  ['another nonce', { claims: { nonce: 'other-nonce' } }, 403, 'rejected'],
  ['a bad signature', { corruptSignature: true }, 403, 'rejected'],
  ['an empty subject', { claims: { sub: '' } }, 403, 'rejected'],
  ['a body that is not JSON', { answer: tokenAnswer(`{"access_token":${ACCESS_TOKEN}}`, {}) }, 403, 'rejected'],
  ['a spent code', { answer: tokenAnswer('{"error":"invalid_grant"}', { status: 400 }) }, 400, 'expired'],
  ['a challenged client', { answer: tokenAnswer('{"error":"invalid_client"}', { status: 401, headers: { 'www-authenticate': 'Basic realm="sso"' } }) }, 500, 'misconfigured'],
  ['an outage', { answer: tokenAnswer('', { status: 503 }) }, 502, 'provider_unavailable'],
])('%s ends sign-in and leaves nothing confidential in the log', async (_case, misbehavior, status, code) => {
  const { repo, signIn, authorization } = await setup();
  expect(await signIn(misbehavior)).toMatchObject({ status, body: { code } });
  expect(await repo.externalIdentities.listAll()).toEqual([]);
  expect(logged.includes(`'${code}'`)).toBe(code !== 'expired');
  for (const secret of [CLIENT_SECRET, CODE, ACCESS_TOKEN, 'alice', authorization().get('state')!, authorization().get('nonce')!]) expect(logged.join('\n')).not.toContain(secret);
});

test('the log repeats why the provider refused', async () => {
  const { signIn } = await setup();
  const answer = tokenAnswer('{"error":"invalid_client","error_description":"Unknown client"}', { status: 400 });
  expect(await signIn({ answer })).toMatchObject({ status: 500, body: { code: 'misconfigured' } });
  const log = logged.join('\n');
  expect(log).toContain('invalid_client');
  expect(log).toContain('Unknown client');
});

test('starting returns to the sign-in page while the provider is unreachable or names another issuer', async () => {
  const { misbehave } = await setup();
  const start = async () => (await requestApp('/auth/oidc/start', {})).headers.get('location');
  misbehave({ answer: () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('bad response'), { data: ACCESS_TOKEN }) }); } });
  expect(await start()).toBe(`${ORIGIN}/?sso_error=provider_unavailable`);
  const log = logged.join('\n');
  expect(log).toContain('https://sso.example.com');
  expect(log).toContain('fetch failed');
  expect(log).toContain('bad response');
  expect(log).not.toContain(ACCESS_TOKEN);

  misbehave({ answer: () => Response.json({ issuer: 'https://sso.example.com/' }) });
  expect(await start()).toBe(`${ORIGIN}/?sso_error=misconfigured`);
  misbehave({});
  expect(await start()).toContain('https://sso.example.com/authorize?');
});

test.each([['access_denied', 400, 'cancelled', 0], ['temporarily_unavailable', 502, 'provider_unavailable', 1], ['invalid_scope', 500, 'misconfigured', 1]])('the provider answering %s is reported by code', async (error, status, code, lines) => {
  const { start, complete } = await setup();
  const { state, cookie } = await start();
  expect(await complete({ error, state }, { cookie })).toMatchObject({ status, body: { code } });
  expect(logged.filter(line => line === `'${code}'`)).toHaveLength(lines);
});

test('provider metadata is read once every five minutes, also by simultaneous and after failed sign-ins', async () => {
  const { requested, start, signIn } = await setup();
  vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
  const reads = () => requested.filter(path => path.endsWith('/openid-configuration')).length;
  await Promise.all([start(), start()]);
  await signIn({ corruptSignature: true });
  await signIn();
  expect(reads()).toBe(1);
  vi.setSystemTime(new Date('2026-06-01T00:05:00Z'));
  await signIn();
  expect(reads()).toBe(2);
});

test('the sign-in page is offered the provider only while single sign-on is on', async () => {
  const { repo } = await setup();
  const offer = async () => (await (await requestApp('/api/bootstrap', {})).json()).single_sign_on;
  expect(await offer()).toEqual({ providerName: 'Authentik', startUrl: `${ORIGIN}/auth/oidc/start` });
  await repo.singleSignOn.save({ ...await repo.singleSignOn.get(), enabled: false });
  expect(await offer()).toBeNull();
  expect((await requestApp('/auth/oidc/start', {})).status).toBe(404);
});

test('seals a validated return_to across authorization, failures, and concurrent tabs while dropping untrusted values', async () => {
  const { start, complete, signIn, misbehave } = await setup();
  const target = '/dashboard/monitor/requests?key=k1#record-9';

  // Run start-failure checks before the first discovery warms the 5-minute cache.
  misbehave({ answer: () => { throw new TypeError('offline'); } });
  expect((await requestApp(`/auth/oidc/start?return_to=${encodeURIComponent(target)}`, {})).headers.get('location')).toBe(
    `${ORIGIN}/?sso_error=provider_unavailable&return_to=${encodeURIComponent(target)}`,
  );
  expect((await requestApp('/auth/oidc/start?return_to=https%3A%2F%2Fevil.example%2Fdashboard', {})).headers.get('location')).toBe(
    `${ORIGIN}/?sso_error=provider_unavailable`,
  );
  misbehave({});

  expect((await signIn({}, target)).body.returnTo).toBe(target);
  expect((await signIn({}, 'https://evil.example/dashboard')).body.returnTo).toBeNull();
  expect((await signIn({}, '/auth/logout')).body.returnTo).toBeNull();

  // Callback failures return the sealed return_to once the cookie opens, and null when it cannot.
  const cancelled = await start(target);
  expect(await complete({ error: 'access_denied', state: cancelled.state }, { cookie: cancelled.cookie })).toMatchObject({
    status: 400,
    body: { code: 'cancelled', returnTo: target },
  });
  expect(await complete({ code: CODE, state: cancelled.state }, {})).toMatchObject({
    status: 400,
    body: { code: 'expired', returnTo: null },
  });

  // Separate tabs keep separate sealed return_to targets keyed by state.
  const firstTab = await start('/dashboard/admin/users');
  const secondTab = await start('/dashboard/settings');
  expect(await complete({ error: 'access_denied', state: firstTab.state }, { cookie: firstTab.cookie })).toMatchObject({
    body: { code: 'cancelled', returnTo: '/dashboard/admin/users' },
  });
  expect(await complete({ error: 'access_denied', state: secondTab.state }, { cookie: secondTab.cookie })).toMatchObject({
    body: { code: 'cancelled', returnTo: '/dashboard/settings' },
  });
});
