import { afterEach, expect, test } from 'vitest';

import { requestApp, setupAppTest } from '../test-utils/app.ts';
import { getFetch, initFetch } from '@floway-dev/platform';

const ISSUER = 'https://sso.example.com/application/o/floway/';
const originalFetch = getFetch();
afterEach(() => initFetch(originalFetch));

const metadata = {
  issuer: ISSUER,
  authorization_endpoint: 'https://sso.example.com/authorize',
  token_endpoint: 'https://sso.example.com/token',
  jwks_uri: 'https://sso.example.com/jwks',
  id_token_signing_alg_values_supported: ['RS256'],
};

const setup = async () => {
  initFetch(async () => Response.json(metadata));
  const { repo, adminSession } = await setupAppTest();
  const members = await repo.groups.create('Members', 120);
  const engineering = await repo.groups.create('Engineering', 210);
  const settings = {
    enabled: true,
    providerName: 'Authentik',
    issuer: ISSUER,
    clientId: 'floway-client',
    clientSecret: 'client-secret',
    publicOrigin: 'https://floway.example.com',
    scopes: 'openid profile email',
    defaultGroupIds: [members.id, engineering.id],
    sessionTtlHours: 168,
  };
  const request = async (method: string, path: string, body?: unknown) => {
    const response = await requestApp(`/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { members, engineering, settings, request, save: (changes: Partial<typeof settings>) => request('PUT', '/single-sign-on', { ...settings, ...changes }) };
};

test('settings are kept half filled in while off, and stored trimmed once they are complete', async () => {
  const { settings, request, save } = await setup();
  expect((await save({ enabled: false, issuer: '', defaultGroupIds: [] })).status).toBe(200);
  expect((await save({ enabled: true, defaultGroupIds: [] })).status).toBe(200);
  expect((await save({ issuer: ` ${ISSUER} `, publicOrigin: 'https://floway.example.com/' })).status).toBe(200);
  expect((await request('GET', '/single-sign-on')).body).toEqual(settings);
});

test.each([
  [{ issuer: '', clientId: '' }, 'Issuer URL, Client ID'],
  [{ issuer: 'http://sso.example.com/' }, 'Issuer URL must use https'],
  [{ publicOrigin: 'https://floway.example.com/login/callback' }, 'such as https://floway.example.com'],
  [{ scopes: 'profile' }, 'Scopes must include openid'],
  [{ sessionTtlHours: 0 }, 'Session length'],
  [{ defaultGroupIds: [1, 1] }, 'duplicates'],
  [{ defaultGroupIds: [1, 99] }, 'default groups no longer exist'],
])('single sign-on is not turned on with %o', async (changes, error) => {
  const { request, save } = await setup();
  expect(await save(changes)).toMatchObject({ status: 400, body: { error: expect.stringContaining(error) } });
  expect((await request('GET', '/single-sign-on')).body.enabled).toBe(false);
});

test('default groups cannot be deleted until single sign-on stops using them', async () => {
  const { members, engineering, request, save } = await setup();
  await save({});
  expect((await request('DELETE', `/groups/${members.id}`)).status).toBe(409);
  expect((await request('DELETE', `/groups/${engineering.id}`)).status).toBe(409);
  await save({ defaultGroupIds: [members.id] });
  expect((await request('DELETE', `/groups/${engineering.id}`)).status).toBe(200);
  await save({ enabled: false });
  expect((await request('DELETE', `/groups/${members.id}`)).status).toBe(200);
});

test.each<[string, () => Response, string]>([
  ['names another issuer', () => Response.json({ ...metadata, issuer: 'https://sso.example.com/' }), 'issuer'],
  ['publishes no keys', () => Response.json({ ...metadata, jwks_uri: undefined }), 'jwks_uri'],
  ['signs only with the client secret', () => Response.json({ ...metadata, id_token_signing_alg_values_supported: ['HS256'] }), 'HS256'],
  ['is down', () => new Response(null, { status: 503 }), 'https://sso.example.com answered 503'],
])('a provider that %s fails the connection test and is not turned on', async (_case, answer, error) => {
  const { request, save } = await setup();
  const test = () => request('POST', '/single-sign-on/test', { issuer: ISSUER });
  expect(await test()).toEqual({ status: 200, body: { ok: true } });
  initFetch(async () => answer());
  expect(await test()).toEqual({ status: 400, body: { error: expect.stringContaining(error) } });
  expect(await save({})).toEqual({ status: 400, body: { error: expect.stringContaining(error) } });
  expect((await save({ enabled: false })).status).toBe(200);
});
