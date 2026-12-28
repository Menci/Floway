import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { readOidcConfig } from '../../src/auth/oidc/config.ts';
import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { getFetch, initEnv, initFetch } from '@floway-dev/platform';

// Installed before the app is imported: the request logger keeps the console.log
// it finds when the app is built, so a later spy would never see its lines.
const printed = await vi.hoisted(async () => {
  const { inspect } = await import('node:util');
  const lines: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    console[method] = (...values: unknown[]) => {
      lines.push(values.map(value => typeof value === 'string' ? value : inspect(value, { depth: Infinity, showHidden: true })).join(' '));
    };
  }
  return lines;
});

type Fetcher = ReturnType<typeof getFetch>;
const originalFetch = getFetch();

// Its own for every test, since the gateway remembers what a provider published.
let ISSUER: string;
let providers = 0;
const ORIGIN = 'https://floway.example.com';
const CLIENT_ID = 'floway-client';
const CLIENT_SECRET = 'client-secret-value';

const base64url = (value: string | Uint8Array): string => Buffer.from(value).toString('base64url');

const createSigningKey = async (kid: string) => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  return { kid, privateKey: pair.privateKey, jwk: { ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid, alg: 'RS256', use: 'sig' } };
};
type SigningKey = Awaited<ReturnType<typeof createSigningKey>>;

const signingKeys = await Promise.all([createSigningKey('first'), createSigningKey('second')]);

interface IssuedCode {
  readonly nonce: string;
  readonly challenge: string;
  readonly claims: Record<string, unknown>;
}

// An OpenID provider reached only through the injected fetch. It enforces what
// a real one does at the token endpoint: single-use codes, PKCE, and the client
// secret.
class Provider {
  private readonly codes = new Map<string, IssuedCode>();
  readonly secrets: string[] = [CLIENT_SECRET];
  readonly paths: string[] = [];
  signingKey: SigningKey = signingKeys[0]!;
  publishedKeys: SigningKey[] = [signingKeys[0]!];
  claimOverrides: Record<string, unknown> = {};
  algorithm = 'RS256';
  corruptSignature = false;
  // Replaces the answer at one endpoint.
  intercept: (path: string) => Response | undefined = () => undefined;

  // The person approves the request, and the provider redirects back.
  approve(authorizationUrl: string, claims: Record<string, unknown> = {}): URLSearchParams {
    const request = new URL(authorizationUrl).searchParams;
    const code = `code-${crypto.randomUUID()}`;
    this.codes.set(code, {
      nonce: request.get('nonce')!,
      challenge: request.get('code_challenge')!,
      claims: { sub: 'alice-subject', preferred_username: 'alice', ...claims },
    });
    this.secrets.push(code, request.get('state')!, request.get('nonce')!);
    return new URLSearchParams({ code, state: request.get('state')! });
  }

  private async idToken(issued: IssuedCode): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const payload = { iss: ISSUER, aud: CLIENT_ID, iat: now, exp: now + 300, nonce: issued.nonce, ...issued.claims, ...this.claimOverrides };
    const signed = `${base64url(JSON.stringify({ alg: this.algorithm, kid: this.signingKey.kid }))}.${base64url(JSON.stringify(payload))}`;
    const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', this.signingKey.privateKey, new TextEncoder().encode(signed)));
    if (this.corruptSignature) signature[0]! ^= 0xff;
    return `${signed}.${base64url(signature)}`;
  }

  readonly fetch: Fetcher = async (url, init) => {
    const { pathname } = new URL(url);
    this.paths.push(pathname);
    const intercepted = this.intercept(pathname);
    if (intercepted !== undefined) return intercepted;
    if (pathname.endsWith('/.well-known/openid-configuration')) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: 'https://sso.example.com/application/o/authorize/',
        token_endpoint: 'https://sso.example.com/application/o/token/',
        jwks_uri: `${ISSUER}jwks/`,
        id_token_signing_alg_values_supported: [this.algorithm],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
      });
    }
    if (pathname.endsWith('/jwks/')) return Response.json({ keys: this.publishedKeys.map(key => key.jwk) });
    const body = init.body as URLSearchParams;
    const code = body.get('code')!;
    const issued = this.codes.get(code);
    this.codes.delete(code);
    const verifierDigest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.get('code_verifier')!)));
    this.secrets.push(body.get('code_verifier')!);
    if (body.get('client_secret') !== CLIENT_SECRET) return Response.json({ error: 'invalid_client' }, { status: 400 });
    if (issued === undefined || base64url(verifierDigest) !== issued.challenge || body.get('redirect_uri') !== `${ORIGIN}/login/callback`) {
      return Response.json({ error: 'invalid_grant', error_description: `bad code ${code}` }, { status: 400 });
    }
    const idToken = await this.idToken(issued);
    const accessToken = `access-${crypto.randomUUID()}`;
    this.secrets.push(idToken, accessToken);
    return Response.json({ access_token: accessToken, token_type: 'Bearer', id_token: idToken });
  };
}

// A browser's cookie jar, reduced to the Set-Cookie behavior sign-in relies on.
const createBrowser = () => {
  const cookies = new Map<string, string>();
  const absorb = (response: Response): void => {
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const separator = pair!.indexOf('=');
      const name = pair!.slice(0, separator);
      if (/;\s*Max-Age=0/i.test(line)) cookies.delete(name);
      else cookies.set(name, pair!.slice(separator + 1));
    }
  };
  return {
    cookies,
    async start() {
      const response = await requestApp('/auth/oidc/start', {});
      absorb(response);
      return response;
    },
    async complete(callback: URLSearchParams, headers: Record<string, string> = {}) {
      const response = await requestApp('/auth/oidc/complete', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
          ...headers,
        },
        body: JSON.stringify({ callback: `?${callback}` }),
      });
      absorb(response);
      return response;
    },
  };
};

const setup = async (env: Record<string, string> = {}) => {
  const { repo, adminSession } = await setupAppTest();
  const group = await repo.groups.create('Members', 120);
  const provider = new Provider();
  const configure = (overrides: Record<string, string>) => {
    const values: Record<string, string> = {
      ADMIN_KEY: 'admin-test-key',
      OIDC_ENABLED: 'true',
      OIDC_PROVIDER_NAME: 'Authentik',
      OIDC_ISSUER: ISSUER,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_CLIENT_SECRET: CLIENT_SECRET,
      OIDC_PUBLIC_ORIGIN: ORIGIN,
      OIDC_DEFAULT_GROUP: 'members',
      ...overrides,
    };
    initEnv(name => values[name]);
  };
  configure(env);
  initFetch((url, init) => provider.fetch(url, init));
  const signIn = async (claims?: Record<string, unknown>, browser = createBrowser()) => {
    const started = await browser.start();
    return await browser.complete(provider.approve(started.headers.get('location')!, claims));
  };
  const signedInUser = async (claims?: Record<string, unknown>) => {
    const response = await signIn(claims);
    expect(response.status).toBe(200);
    return (await response.json() as { user: { id: number; username: string } }).user;
  };
  return { repo, adminSession, group, provider, configure, signIn, signedInUser };
};

const failure = async (response: Response) => ({ status: response.status, code: (await response.json() as { code?: string }).code });

beforeEach(() => {
  printed.length = 0;
  providers += 1;
  ISSUER = `https://sso.example.com/application/o/floway-${providers}/`;
});

afterEach(() => {
  vi.useRealTimers();
  initEnv(() => '');
  initFetch(originalFetch);
});

describe('starting', () => {
  test('sends the browser to the provider with PKCE, state, and nonce, and seals the attempt in a strict cookie', async () => {
    await setup();
    const response = await requestApp('/auth/oidc/start', {});
    expect(response.status).toBe(302);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const location = new URL(response.headers.get('location')!);
    expect(location.origin + location.pathname).toBe('https://sso.example.com/application/o/authorize/');
    expect(Object.fromEntries(location.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: `${ORIGIN}/login/callback`,
      response_type: 'code',
      scope: 'openid profile',
      state: expect.stringMatching(/^.{43}$/),
      nonce: expect.stringMatching(/^.{43}$/),
      code_challenge: expect.stringMatching(/^.{43}$/),
      code_challenge_method: 'S256',
    });
    const [cookie, ...rest] = response.headers.getSetCookie();
    expect(rest).toEqual([]);
    expect(cookie).toMatch(/^__Host-floway_sign_in_[0-9a-f]{16}=/);
    expect(cookie!.split('; ').slice(1).toSorted()).toEqual(['HttpOnly', 'Max-Age=600', 'Path=/', 'SameSite=Strict', 'Secure']);
    expect(cookie).not.toContain(location.searchParams.get('state')!);
  });

  test('uses an unprefixed cookie on a loopback http deployment', async () => {
    await setup({ OIDC_PUBLIC_ORIGIN: 'http://127.0.0.1:5174/' });
    const [cookie] = (await requestApp('/auth/oidc/start', {})).headers.getSetCookie();
    expect(cookie).toMatch(/^floway_sign_in_[0-9a-f]{16}=/);
    expect(cookie).not.toContain('Secure');
    expect(cookie).toContain('HttpOnly');
  });

  test.each([
    ['the provider is unreachable', 'provider_unavailable', () => { throw new TypeError('fetch failed'); }],
    ['the provider fails', 'provider_unavailable', () => new Response('down', { status: 503 })],
    ['the discovery document is missing', 'misconfigured', () => new Response('no such provider', { status: 404 })],
    ['the discovery document names another issuer', 'misconfigured', () => Response.json({ issuer: 'https://sso.example.com/application/o/other/' })],
  ] as const)('returns to the sign-in page when %s', async (_case, code, answer) => {
    const { provider } = await setup();
    provider.intercept = answer;
    const response = await requestApp('/auth/oidc/start', {});
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`${ORIGIN}/?sso_error=${code}`);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

describe('completing', () => {
  test('the first sign-in creates an ordinary user with one key in the default group, and later ones return to it', async () => {
    const { repo, group, signIn, signedInUser } = await setup();
    const first = await signIn();
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const body = await first.json() as { token: string; user: { id: number } };
    expect(body).toEqual({
      token: expect.stringMatching(/^[0-9a-f]{64}$/),
      user: expect.objectContaining({ username: 'alice', isAdmin: false, hasExternalIdentity: true }),
    });
    expect((await repo.users.getById(body.user.id))?.passwordHash).toBeNull();
    expect((await repo.apiKeys.listByUserId(body.user.id)).map(key => key.name)).toEqual(['Default']);
    expect(await repo.groups.listIdsByUserId(body.user.id)).toEqual([group.id]);
    const me = await requestApp('/auth/me', { headers: { 'x-floway-session': body.token } });
    expect(me.status).toBe(200);

    await repo.groups.setMember(group.id, body.user.id, false);
    expect((await signedInUser({ preferred_username: 'alice-renamed' })).id).toBe(body.user.id);
    expect(await repo.groups.listIdsByUserId(body.user.id)).toEqual([]);
    expect(await repo.apiKeys.listByUserId(body.user.id)).toHaveLength(1);
    expect((await repo.users.getById(body.user.id))?.username).toBe('alice');
    expect((await repo.externalIdentities.getByUserId(body.user.id))?.providerUsername).toBe('alice-renamed');
  });

  test('a name matching an existing user leads to a new numbered user', async () => {
    const { repo, signedInUser } = await setup();
    const admin = (await repo.users.getById(1))!;
    const user = await signedInUser({ sub: 'someone', preferred_username: admin.username.toUpperCase(), email: 'admin@example.com' });
    expect(user.id).not.toBe(1);
    expect(user.username).toBe(`${admin.username.toUpperCase()}-2`);
    expect((await signedInUser({ sub: 'someone-else', preferred_username: admin.username })).username).toBe(`${admin.username}-3`);
    expect(await repo.externalIdentities.getByUserId(1)).toBeNull();
  });

  test.each([
    ['alice@example.com', 'alice-example.com'],
    ['张三', 'sso-user'],
    ['   ', 'sso-user'],
    [undefined, 'sso-user'],
    [42, 'sso-user'],
    ['x'.repeat(80), 'x'.repeat(64)],
  ])('derives a valid username from the provider username %j', async (preferred, expected) => {
    const { signedInUser } = await setup();
    expect((await signedInUser({ preferred_username: preferred })).username).toBe(expected);
  });

  test('concurrent first sign-ins of one person share one user', async () => {
    const { repo, signedInUser } = await setup();
    const users = await Promise.all([signedInUser(), signedInUser(), signedInUser()]);
    expect(new Set(users.map(user => user.id)).size).toBe(1);
    expect(await repo.externalIdentities.listAll()).toHaveLength(1);
    expect(await repo.apiKeys.listByUserId(users[0]!.id)).toHaveLength(1);
  });

  test('a missing default group stops new people and not existing ones', async () => {
    const { repo, configure, signIn, signedInUser } = await setup();
    const alice = await signedInUser();
    const before = (await repo.users.listIncludingDeleted()).length;
    configure({ OIDC_DEFAULT_GROUP: 'Nobody' });
    expect(await failure(await signIn({ sub: 'newcomer', preferred_username: 'newcomer' }))).toEqual({ status: 500, code: 'misconfigured' });
    expect(await repo.users.listIncludingDeleted()).toHaveLength(before);
    expect((await signedInUser()).id).toBe(alice.id);
    expect(printed.join('\n')).toContain('OIDC_DEFAULT_GROUP names "Nobody"');
  });

  test('a deleted user stays out and is not created again', async () => {
    const { repo, adminSession, signIn, signedInUser } = await setup();
    const alice = await signedInUser();
    const [key] = await repo.apiKeys.listByUserId(alice.id);
    const removed = await requestApp(`/api/users/${alice.id}`, { method: 'DELETE', headers: { 'x-floway-session': adminSession } });
    expect(removed.status).toBe(200);
    const before = (await repo.users.listIncludingDeleted()).length;
    expect(await failure(await signIn())).toEqual({ status: 403, code: 'account_removed' });
    expect(await repo.users.listIncludingDeleted()).toHaveLength(before);
    expect(await repo.apiKeys.findByRawKey(key!.key)).toBeNull();
  });

  test('a deleted user who is let back in becomes a new user', async () => {
    const { repo, adminSession, group, signIn, signedInUser } = await setup();
    const alice = await signedInUser();
    const [key] = await repo.apiKeys.listByUserId(alice.id);
    const headers = { 'x-floway-session': adminSession };
    const release = () => requestApp(`/api/users/${alice.id}/external-identity`, { method: 'DELETE', headers });
    expect((await release()).status).toBe(404);

    await requestApp(`/api/users/${alice.id}`, { method: 'DELETE', headers });
    expect((await signIn()).status).toBe(403);
    expect((await release()).status).toBe(200);
    expect((await release()).status).toBe(404);

    const again = await signedInUser();
    expect(again).toMatchObject({ username: 'alice' });
    expect(again.id).not.toBe(alice.id);
    expect(await repo.groups.listIdsByUserId(again.id)).toEqual([group.id]);
    expect(await repo.apiKeys.findByRawKey(key!.key)).toBeNull();
  });

  test.each([
    ['the seven-day default', '', 168],
    ['the configured lifetime', '2', 2],
  ])('the session ends after %s, whatever the setting becomes', async (_case, configured, hours) => {
    const { repo, configure, signIn } = await setup({ OIDC_SESSION_TTL_HOURS: configured });
    vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
    const { token } = await (await signIn()).json() as { token: string };
    const end = Date.parse('2026-06-01T00:00:00Z') + hours * 60 * 60 * 1000;
    expect((await repo.sessions.getByIdAndTouch(token))!.expiresAt).toBe(new Date(end).toISOString());

    configure({ OIDC_ENABLED: 'false', OIDC_SESSION_TTL_HOURS: 'a week' });
    const me = async () => (await requestApp('/auth/me', { headers: { 'x-floway-session': token } })).status;
    vi.setSystemTime(end - 1);
    expect(await me()).toBe(200);
    vi.setSystemTime(end);
    expect(await me()).toBe(401);
  });
});

describe('the sign-in attempt', () => {
  test('two tabs finish independently', async () => {
    const { provider } = await setup();
    const browser = createBrowser();
    const [first, second] = [await browser.start(), await browser.start()].map(response => response.headers.get('location')!);
    expect(browser.cookies.size).toBe(2);
    expect((await browser.complete(provider.approve(first!))).status).toBe(200);
    expect((await browser.complete(provider.approve(second!))).status).toBe(200);
    expect(browser.cookies.size).toBe(0);
  });

  test('a callback cannot be used twice, even when the cookie is kept', async () => {
    const { provider } = await setup();
    const browser = createBrowser();
    const callback = provider.approve((await browser.start()).headers.get('location')!);
    const kept = new Map(browser.cookies);
    expect((await browser.complete(callback)).status).toBe(200);
    expect(await failure(await browser.complete(callback))).toEqual({ status: 400, code: 'expired' });
    for (const [name, value] of kept) browser.cookies.set(name, value);
    expect(await failure(await browser.complete(callback))).toEqual({ status: 400, code: 'expired' });
  });

  test('another browser cannot finish it', async () => {
    const { provider } = await setup();
    const callback = provider.approve((await createBrowser().start()).headers.get('location')!);
    const other = createBrowser();
    await other.start();
    expect(await failure(await other.complete(callback))).toEqual({ status: 400, code: 'expired' });
    expect(provider.paths.some(path => path.endsWith('/token/'))).toBe(false);
  });

  test('one state cannot borrow the cookie of another', async () => {
    const { provider } = await setup();
    const browser = createBrowser();
    const callback = provider.approve((await browser.start()).headers.get('location')!);
    const other = createBrowser();
    await other.start();
    const [name] = [...browser.cookies.keys()];
    browser.cookies.set(name!, [...other.cookies.values()][0]!);
    expect(await failure(await browser.complete(callback))).toEqual({ status: 400, code: 'expired' });
  });

  test.each([
    ['altered', (value: string) => `${value.slice(0, -4)}${value.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`],
    ['truncated', (value: string) => value.slice(0, 10)],
    ['not base64url', () => '%%%'],
  ])('a cookie that is %s is refused', async (_case, change) => {
    const { provider } = await setup();
    const browser = createBrowser();
    const callback = provider.approve((await browser.start()).headers.get('location')!);
    for (const [name, value] of browser.cookies) browser.cookies.set(name, change(value));
    expect(await failure(await browser.complete(callback))).toEqual({ status: 400, code: 'expired' });
  });

  test('it lapses after ten minutes and does not survive a new client secret', async () => {
    const { provider, configure } = await setup();
    const browser = createBrowser();
    vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
    const callback = provider.approve((await browser.start()).headers.get('location')!);
    vi.setSystemTime(new Date('2026-06-01T00:10:00Z'));
    expect(await failure(await browser.complete(callback))).toEqual({ status: 400, code: 'expired' });

    const second = provider.approve((await browser.start()).headers.get('location')!);
    configure({ OIDC_CLIENT_SECRET: 'rotated' });
    expect(await failure(await browser.complete(second))).toEqual({ status: 400, code: 'expired' });
  });

  test.each([undefined, 'https://evil.example.com', 'http://floway.example.com'])('completion from origin %s is refused', async origin => {
    const { repo, provider } = await setup();
    const browser = createBrowser();
    const callback = provider.approve((await browser.start()).headers.get('location')!);
    const response = await requestApp('/auth/oidc/complete', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(origin === undefined ? {} : { origin }),
      },
      body: JSON.stringify({ callback: `?${callback}` }),
    });
    expect(await failure(response)).toEqual({ status: 403, code: 'rejected' });
    expect(await repo.externalIdentities.listAll()).toEqual([]);
  });
});

describe('provider answers', () => {
  const refusals: ReadonlyArray<readonly [string, { status: number; code: string }, (provider: Provider) => void]> = [
    ['another issuer', { status: 403, code: 'rejected' }, provider => { provider.claimOverrides = { iss: 'https://sso.example.com/application/o/other/' }; }],
    ['another audience', { status: 403, code: 'rejected' }, provider => { provider.claimOverrides = { aud: 'other-client' }; }],
    ['a shared audience issued to another client', { status: 403, code: 'rejected' }, provider => { provider.claimOverrides = { aud: [CLIENT_ID, 'other'], azp: 'other' }; }],
    ['another nonce', { status: 403, code: 'rejected' }, provider => { provider.claimOverrides = { nonce: 'stale' }; }],
    ['an expired token', { status: 403, code: 'rejected' }, provider => { provider.claimOverrides = { exp: 1000 }; }],
    ['an empty subject', { status: 403, code: 'rejected' }, provider => { provider.claimOverrides = { sub: '' }; }],
    ['a corrupted signature', { status: 403, code: 'rejected' }, provider => { provider.corruptSignature = true; }],
    ['a key the provider does not publish', { status: 403, code: 'rejected' }, provider => { provider.signingKey = signingKeys[1]!; }],
    ['a symmetric signature', { status: 403, code: 'rejected' }, provider => { provider.algorithm = 'HS256'; }],
    ['a token endpoint outage', { status: 502, code: 'provider_unavailable' }, provider => { provider.intercept = path => path.endsWith('/token/') ? new Response('down', { status: 502 }) : undefined; }],
    ['a key endpoint outage', { status: 502, code: 'provider_unavailable' }, provider => { provider.intercept = path => path.endsWith('/jwks/') ? new Response('down', { status: 502 }) : undefined; }],
    ['a refused client', { status: 500, code: 'misconfigured' }, provider => { provider.intercept = path => path.endsWith('/token/') ? Response.json({ error: 'invalid_client' }, { status: 401, headers: { 'www-authenticate': 'Basic realm="authentik"' } }) : undefined; }],
    ['a token response that is not JSON', { status: 403, code: 'rejected' }, provider => { provider.intercept = path => path.endsWith('/token/') ? new Response('<p>leaked-body</p>', { headers: { 'content-type': 'application/json' } }) : undefined; }],
  ];

  test.each(refusals)('%s ends sign-in without creating a user or disclosing anything', async (_case, expected, arrange) => {
    const { repo, provider } = await setup();
    const browser = createBrowser();
    const location = (await browser.start()).headers.get('location')!;
    provider.secrets.push(...browser.cookies.values(), 'leaked-body', 'alice-subject');
    const callback = provider.approve(location);
    arrange(provider);
    const response = await browser.complete(callback);
    const text = await response.text();
    expect({ status: response.status, code: (JSON.parse(text) as { code: string }).code }).toEqual(expected);
    expect(browser.cookies.size).toBe(0);
    expect(await repo.externalIdentities.listAll()).toEqual([]);
    expect(printed.some(line => line.startsWith('[oidc]'))).toBe(true);
    for (const secret of provider.secrets) {
      expect(text).not.toContain(secret);
      expect(printed.join('\n')).not.toContain(secret);
    }
  });

  test('a successful sign-in prints none of its secrets', async () => {
    const { provider } = await setup();
    const browser = createBrowser();
    const location = (await browser.start()).headers.get('location')!;
    provider.secrets.push(...browser.cookies.values());
    const response = await browser.complete(provider.approve(location));
    const { token } = await response.json() as { token: string };
    expect(printed.some(line => line.includes('POST /auth/oidc/complete'))).toBe(true);
    for (const secret of [...provider.secrets, token]) expect(printed.join('\n')).not.toContain(secret);
  });

  test('what it published is reused for five minutes', async () => {
    const { provider, signedInUser } = await setup();
    vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
    const requested = async () => {
      provider.paths.length = 0;
      await signedInUser();
      return provider.paths.map(path => path.split('/').findLast(part => part !== ''));
    };
    expect(await requested()).toEqual(['openid-configuration', 'token', 'jwks']);
    expect(await requested()).toEqual(['token']);
    vi.setSystemTime(new Date('2026-06-01T00:05:00Z'));
    expect(await requested()).toEqual(['openid-configuration', 'token', 'jwks']);
  });

  test('a replaced signing key is picked up, at the latest by the second attempt', async () => {
    const { provider, signIn, signedInUser } = await setup();
    vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
    const before = await signedInUser();
    const replaceKey = (key: SigningKey) => {
      provider.signingKey = key;
      provider.publishedKeys = [key];
    };
    replaceKey(signingKeys[1]!);
    expect(await failure(await signIn())).toEqual({ status: 403, code: 'rejected' });
    expect((await signedInUser()).id).toBe(before.id);

    replaceKey(signingKeys[0]!);
    vi.setSystemTime(new Date('2026-06-01T00:01:00Z'));
    expect((await signedInUser()).id).toBe(before.id);
  });

  test('a failed read of its metadata is not remembered', async () => {
    const { provider, signIn } = await setup();
    provider.intercept = () => new Response('down', { status: 503 });
    expect((await requestApp('/auth/oidc/start', {})).headers.get('location')).toBe(`${ORIGIN}/?sso_error=provider_unavailable`);
    provider.intercept = () => undefined;
    expect((await signIn()).status).toBe(200);
  });

  test.each([
    ['access_denied', { status: 400, code: 'cancelled' }],
    ['temporarily_unavailable', { status: 502, code: 'provider_unavailable' }],
    ['invalid_scope', { status: 500, code: 'misconfigured' }],
  ])('an authorization error of %s reaches the browser without its description', async (error, expected) => {
    await setup();
    const browser = createBrowser();
    const state = new URL((await browser.start()).headers.get('location')!).searchParams.get('state')!;
    const response = await browser.complete(new URLSearchParams({ error, error_description: 'provider-text', state }));
    const text = await response.text();
    expect({ status: response.status, code: (JSON.parse(text) as { code: string }).code }).toEqual(expected);
    expect(text).not.toContain('provider-text');
    expect(browser.cookies.size).toBe(0);
  });
});

// The line after the tag is all that the log of a deployed Worker keeps.
describe('the log states why sign-in failed', () => {
  const logged = () => printed.filter(line => line.startsWith('[oidc] ')).map(line => line.split('\n')[0]!.slice('[oidc] '.length));
  const tokenAnswer = (body: unknown, init: ResponseInit) => (path: string) => path.endsWith('/token/') ? Response.json(body, init) : undefined;

  test.each<[string, (provider: Provider) => void, string]>([
    [
      'a refused client',
      provider => { provider.intercept = tokenAnswer({ error: 'invalid_client', error_description: 'Client authentication failed' }, { status: 400 }); },
      'server responded with an error in the response body {"status":400,"error":"invalid_client","error_description":"Client authentication failed"}',
    ],
    [
      'a client refused with a challenge',
      provider => { provider.intercept = tokenAnswer({ error: 'invalid_client', error_description: 'Wrong secret' }, { status: 401, headers: { 'www-authenticate': 'Basic realm="sso"' } }); },
      'server responded with a challenge in the WWW-Authenticate HTTP Header {"status":401,"error":"invalid_client","error_description":"Wrong secret"}',
    ],
    [
      'a challenge without a readable body',
      provider => { provider.intercept = path => path.endsWith('/token/') ? new Response('denied', { status: 401, headers: { 'www-authenticate': 'Basic realm="sso"' } }) : undefined; },
      'server responded with a challenge in the WWW-Authenticate HTTP Header {"status":401}',
    ],
    [
      'an unexpected status',
      provider => { provider.intercept = path => path.endsWith('/token/') ? new Response('moved', { status: 404, headers: { 'content-type': 'application/json' } }) : undefined; },
      '"response" is not a conform Token Endpoint response (unexpected HTTP status code) {"status":404,"content_type":"application/json"}',
    ],
    [
      'another audience',
      provider => { provider.claimOverrides = { aud: 'other-client' }; },
      'unexpected JWT "aud" (audience) claim value {"expected":"floway-client","actual":"other-client"}',
    ],
    [
      'an expired token',
      provider => { provider.claimOverrides = { exp: 1000 }; },
      'unexpected JWT "exp" (expiration time) claim value, expiration is past current timestamp {"actual":1000,"now":1780272000}',
    ],
    [
      'an unpublished key',
      provider => { provider.signingKey = signingKeys[1]!; },
      'error when selecting a JWT verification key, no applicable keys found {"alg":"RS256","kid":"second"}',
    ],
    [
      'an unsupported algorithm',
      provider => { provider.algorithm = 'HS256'; },
      'unexpected JWT "alg" header parameter {"expected":["RS256"],"alg":"HS256","kid":"first"}',
    ],
    ['another nonce', provider => { provider.claimOverrides = { nonce: 'stale-nonce' }; }, 'unexpected ID Token "nonce" claim value'],
    [
      'a body that is not JSON',
      provider => { provider.intercept = path => path.endsWith('/token/') ? new Response('{"access_token":"leaked-body', { headers: { 'content-type': 'application/json' } }) : undefined; },
      'failed to parse "response" body as JSON',
    ],
  ])('%s', async (_case, arrange, expected) => {
    const { provider } = await setup();
    vi.useFakeTimers({ now: new Date('2026-06-01T00:00:00Z'), toFake: ['Date'] });
    const browser = createBrowser();
    const callback = provider.approve((await browser.start()).headers.get('location')!, { email: 'alice@example.com' });
    arrange(provider);
    await browser.complete(callback);
    expect(logged()).toEqual([`SignInFailure: ${expected}`]);
    for (const secret of [...provider.secrets, 'alice', 'stale-nonce', 'leaked-body']) expect(printed.join('\n')).not.toContain(secret);
  });

  test('a description that quotes the request is redacted', async () => {
    const { provider } = await setup();
    const browser = createBrowser();
    const callback = provider.approve((await browser.start()).headers.get('location')!);
    provider.intercept = tokenAnswer({ error: 'invalid_request', error_description: `code=${callback.get('code')} state=${callback.get('state')} secret=${CLIENT_SECRET}` }, { status: 400 });
    await browser.complete(callback);
    expect(logged()[0]).toContain('"error_description":"code=[redacted] state=[redacted] secret=[redacted]"');
    for (const secret of provider.secrets) expect(printed.join('\n')).not.toContain(secret);
  });

  test('an authorization error with the description the provider gave', async () => {
    await setup();
    const browser = createBrowser();
    const state = new URL((await browser.start()).headers.get('location')!).searchParams.get('state')!;
    await browser.complete(new URLSearchParams({ error: 'invalid_scope', error_description: `No such scope\n[oidc] ${state}`, state }));
    expect(logged()).toEqual(['SignInFailure: authorization response from the server is an error {"error":"invalid_scope","error_description":"No such scope\\n[oidc] [redacted]"}']);
    expect(printed.join('\n')).not.toContain(state);
  });

  test('a discovery document that names another issuer', async () => {
    const { provider } = await setup();
    provider.intercept = () => Response.json({ issuer: 'https://sso.example.com/other/' });
    await requestApp('/auth/oidc/start', {});
    expect(logged()).toEqual([`SignInFailure: "response" body "issuer" property does not match the expected value {"expected":"${ISSUER}","actual":"https://sso.example.com/other/"}`]);
  });

  test('a failed request with every reason in its chain, and without the bytes attached to it', async () => {
    const { provider } = await setup();
    const parserError = Object.assign(new Error('Response does not match the HTTP/1.1 protocol'), { code: 'HPE_INVALID_HEADER_TOKEN', data: 'leaked-body' });
    const refused = new AggregateError([new Error('connect ECONNREFUSED ::1:443'), new Error('connect ECONNREFUSED 127.0.0.1:443')], '');
    for (const cause of [parserError, refused]) {
      provider.intercept = () => { throw new TypeError('fetch failed', { cause }); };
      await requestApp('/auth/oidc/start', {});
    }
    const failed = 'SignInFailure: request to https://sso.example.com failed: fetch failed';
    expect(logged()).toEqual([
      `${failed}: Response does not match the HTTP/1.1 protocol`,
      `${failed}: connect ECONNREFUSED ::1:443: connect ECONNREFUSED 127.0.0.1:443`,
    ]);
    expect(printed.join('\n')).toContain('HPE_INVALID_HEADER_TOKEN');
    expect(printed.join('\n')).not.toContain('leaked-body');
  });
});

describe('configuration', () => {
  const settings = async () => await (await requestApp('/api/site-settings', {})).json();

  test('the public settings name the provider and an absolute start URL', async () => {
    await setup();
    expect(await settings()).toEqual({
      site_name: null,
      single_sign_on: { provider_name: 'Authentik', start_url: `${ORIGIN}/auth/oidc/start` },
    });
  });

  test.each(['', 'false'])('OIDC_ENABLED=%j turns sign-in off whatever else is set', async enabled => {
    await setup({ OIDC_ENABLED: enabled });
    expect(await settings()).toEqual({ site_name: null, single_sign_on: null });
    expect((await requestApp('/auth/oidc/start', {})).status).toBe(404);
    expect((await createBrowser().complete(new URLSearchParams())).status).toBe(404);
  });

  test.each([
    [{ OIDC_ISSUER: '', OIDC_DEFAULT_GROUP: ' ' }, 'OIDC_ISSUER, OIDC_DEFAULT_GROUP'],
    [{ OIDC_ENABLED: 'yes' }, 'OIDC_ENABLED'],
    [{ OIDC_ISSUER: 'http://sso.example.com/' }, 'OIDC_ISSUER'],
    [{ OIDC_PUBLIC_ORIGIN: 'http://floway.example.com' }, 'OIDC_PUBLIC_ORIGIN'],
    [{ OIDC_PUBLIC_ORIGIN: `${ORIGIN}/login/callback` }, `such as ${ORIGIN}`],
    [{ OIDC_PUBLIC_ORIGIN: `${ORIGIN}/?next=1` }, 'OIDC_PUBLIC_ORIGIN'],
    [{ OIDC_SCOPES: 'profile email' }, 'OIDC_SCOPES'],
    [{ OIDC_SESSION_TTL_HOURS: '-1' }, 'OIDC_SESSION_TTL_HOURS'],
    [{ OIDC_SESSION_TTL_HOURS: 'a week' }, 'OIDC_SESSION_TTL_HOURS'],
  ])('%j is an error that names the variable and not the secret', async (overrides, expected) => {
    await setup(overrides);
    let message = '';
    try {
      readOidcConfig();
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(expected);
    expect(message).not.toContain(CLIENT_SECRET);
  });

  test('broken settings keep the public settings readable and are reported by following the button', async () => {
    const { repo } = await setup({ OIDC_ISSUER: '' });
    await repo.siteSettings.save({ siteName: 'My Gateway' });
    expect(await settings()).toEqual({
      site_name: 'My Gateway',
      single_sign_on: { provider_name: 'Authentik', start_url: '/auth/oidc/start' },
    });
    const started = await requestApp('/auth/oidc/start', {});
    expect(started.status).toBe(302);
    expect(started.headers.get('location')).toBe('/?sso_error=misconfigured');
    expect(printed.join('\n')).toContain('OIDC_ENABLED=true requires OIDC_ISSUER');
    const completed = await createBrowser().complete(new URLSearchParams());
    expect(await completed.json()).toEqual({ error: 'Single sign-on is not configured correctly.', code: 'misconfigured' });
    expect(completed.status).toBe(500);
  });
});
