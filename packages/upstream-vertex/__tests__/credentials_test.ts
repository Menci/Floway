import { beforeEach, expect, test } from 'vitest';

import { recordingFetcher, serviceAccountKeyPair, userCredentials, vertexRecord, vertexRuntimeRepo } from './fixtures.ts';
import {
  clearInProcessVertexTokenCache,
  credentialsRequestHeaders,
  ensureVertexAccessToken,
  invalidateVertexAccessToken,
  parseVertexCredentials,
  VertexTokenExchangeError,
} from '../src/credentials.ts';
import type { VertexUpstreamState } from '../src/state.ts';

const base64UrlDecode = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(Buffer.from(value, 'base64url'));

beforeEach(() => {
  clearInProcessVertexTokenCache();
});

test('gcloud user credentials parse and bill to their quota project', () => {
  const credentials = parseVertexCredentials(userCredentials({ refresh_token: 'rt-1' }));
  expect(credentials).toEqual({
    type: 'authorized_user',
    clientId: 'client-id.apps.googleusercontent.com',
    clientSecret: 'client-secret',
    refreshToken: 'rt-1',
    quotaProjectId: 'quota-project',
    tokenUri: 'https://oauth2.googleapis.com/token',
  });
  expect(credentialsRequestHeaders(credentials)).toEqual([['x-goog-user-project', 'quota-project']]);
  expect(credentialsRequestHeaders(credentials, 'fallback-project')).toEqual([['x-goog-user-project', 'quota-project']]);

  const noQuota = parseVertexCredentials(userCredentials({ refresh_token: 'rt-no-quota', quota_project_id: undefined }));
  expect(credentialsRequestHeaders(noQuota, 'configured-project')).toEqual([['x-goog-user-project', 'configured-project']]);

  const legacyTokenUri = parseVertexCredentials(userCredentials({ token_uri: 'https://accounts.google.com/o/oauth2/token' }));
  expect(legacyTokenUri.tokenUri).toBe('https://accounts.google.com/o/oauth2/token');
});

test('credential documents the gateway cannot use alone are refused by name', () => {
  expect(() => parseVertexCredentials('{"type":"external_account","audience":"x"}'))
    .toThrow('type must be authorized_user or service_account, got external_account');
  expect(() => parseVertexCredentials('{"type":"impersonated_service_account"}'))
    .toThrow('got impersonated_service_account');
  expect(() => parseVertexCredentials('not json')).toThrow('must be the JSON document of application_default_credentials.json');
  expect(() => parseVertexCredentials('[]')).toThrow('must be a JSON object');
  expect(() => parseVertexCredentials(userCredentials({ refresh_token: '' }))).toThrow('refresh_token must be a non-empty string');
  expect(() => parseVertexCredentials(userCredentials({ token_uri: 'http://oauth2.googleapis.com/token' }))).toThrow('not an allowed Google OAuth token endpoint');
  expect(() => parseVertexCredentials(userCredentials({ token_uri: 'https://evil.example.com/token' }))).toThrow('not an allowed Google OAuth token endpoint');
  expect(() => parseVertexCredentials(userCredentials({ token_uri: 'https://oauth2.googleapis.com/token?foo=bar' }))).toThrow('not an allowed Google OAuth token endpoint');
  expect(() => parseVertexCredentials(userCredentials({ universe_domain: 'example.com' }))).toThrow('universe_domain example.com is not supported');
  expect(() => parseVertexCredentials(JSON.stringify({ type: 'service_account', client_email: 'a@b', private_key: 'not a key' })))
    .toThrow('private_key must be a PKCS #8 PEM key');
  expect(() => parseVertexCredentials(JSON.stringify({ type: 'service_account', client_email: 'a@b', private_key: '-----BEGIN PRIVATE KEY-----\n   \n-----END PRIVATE KEY-----' })))
    .toThrow('private_key must be a PKCS #8 PEM key');
});

test('a user credential exchanges once, persists into state_json, and hydrates across a cold isolate', async () => {
  const raw = userCredentials({ refresh_token: 'rt-exchange' });
  const record = vertexRecord({ projectId: 'quota-project', location: 'global', credentials: raw });
  const { repo, getState } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);
  const { fetcher, token } = recordingFetcher();

  const [first, second] = await Promise.all([
    ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo }),
    ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo }),
  ]);
  const third = await ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo });

  expect([first.entry.token, second.entry.token, third.entry.token]).toEqual(['ya29.token-1', 'ya29.token-1', 'ya29.token-1']);
  expect(first.freshlyMinted).toBe(true);
  expect(third.freshlyMinted).toBe(false);
  expect(token).toHaveLength(1);
  expect(token[0]!.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
  expect(Object.fromEntries(new URLSearchParams(token[0]!.body))).toEqual({
    grant_type: 'refresh_token',
    client_id: 'client-id.apps.googleusercontent.com',
    client_secret: 'client-secret',
    refresh_token: 'rt-exchange',
  });

  const persisted = getState() as VertexUpstreamState;
  expect(persisted.accessToken?.token).toBe('ya29.token-1');

  // Simulate a cold isolate: process-local memo is empty, so hydration reads state_json.
  clearInProcessVertexTokenCache();
  const hydrated = await ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo });
  expect(hydrated.entry.token).toBe('ya29.token-1');
  expect(hydrated.freshlyMinted).toBe(false);
  expect(token).toHaveLength(1);
});

test('a service account signs an RS256 JWT bearer assertion with kid for the cloud-platform scope', async () => {
  const { credentials: raw, privateKeyId, publicKey } = await serviceAccountKeyPair();
  const record = vertexRecord({ projectId: 'sa-project', location: 'global', credentials: raw });
  const { repo } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);
  expect(credentialsRequestHeaders(credentials)).toEqual([]);
  const { fetcher, token } = recordingFetcher();

  const before = Math.floor(Date.now() / 1000);
  const ensured = await ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo });
  expect(ensured.entry.token).toBe('ya29.token-1');

  const form = new URLSearchParams(token[0]!.body);
  expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header, claims, signature] = form.get('assertion')!.split('.') as [string, string, string];
  expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(header)))).toEqual({ alg: 'RS256', typ: 'JWT', kid: privateKeyId });
  const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(claims))) as Record<string, unknown>;
  expect(payload).toMatchObject({
    iss: 'floway@sa-project.iam.gserviceaccount.com',
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token',
  });
  expect(payload.iat).toBeGreaterThanOrEqual(before);
  expect(payload.exp).toBe((payload.iat as number) + 3600);
  const verified = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, base64UrlDecode(signature), new TextEncoder().encode(`${header}.${claims}`));
  expect(verified).toBe(true);
});

test('a refused exchange preserves full Google status, headers, and body without caching', async () => {
  const raw = userCredentials({ refresh_token: 'rt-revoked' });
  const record = vertexRecord({ projectId: 'quota-project', location: 'global', credentials: raw });
  const { repo } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);
  let calls = 0;
  const fetcher = () => {
    calls += 1;
    return Promise.resolve(Response.json(
      { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
      { status: 400, headers: { 'x-google-trace': 'trace-1' } },
    ));
  };

  const failure = await ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(VertexTokenExchangeError);
  expect((failure as VertexTokenExchangeError).status).toBe(400);
  expect((failure as VertexTokenExchangeError).headers.get('x-google-trace')).toBe('trace-1');
  expect((failure as VertexTokenExchangeError).body).toContain('Token has been expired or revoked.');
  expect((failure as Error).message).toContain('invalid_grant');
  expect((failure as Error).message).toContain('Token has been expired or revoked.');

  await expect(ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo })).rejects.toThrow(VertexTokenExchangeError);
  expect(calls).toBe(2);
});

test('non-JSON or malformed token payloads preserve original error cause and response body', async () => {
  const raw = userCredentials({ refresh_token: 'rt-bad-payload' });
  const record = vertexRecord({ projectId: 'quota-project', location: 'global', credentials: raw });
  const { repo } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);

  const nonJson = await ensureVertexAccessToken({
    upstreamId: record.id,
    credentials,
    fetcher: () => Promise.resolve(new Response('<html>bad gateway</html>', { status: 200 })),
    repo,
  }).catch((error: unknown) => error);
  expect(nonJson).toBeInstanceOf(Error);
  expect((nonJson as Error).message).toContain('<html>bad gateway</html>');
  expect((nonJson as Error).cause).toBeInstanceOf(SyntaxError);

  await expect(ensureVertexAccessToken({
    upstreamId: record.id,
    credentials,
    fetcher: () => Promise.resolve(Response.json({ access_token: 'ya29.bad', expires_in: 0, token_type: 'Bearer' })),
    repo,
  })).rejects.toThrow('invalid token payload');
});

test('invalidating a rejected token clears both isolate and persisted state without evicting a newer token', async () => {
  const raw = userCredentials({ refresh_token: 'rt-race' });
  const record = vertexRecord({ projectId: 'quota-project', location: 'global', credentials: raw });
  const { repo, getState } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);
  const { fetcher, token } = recordingFetcher();

  const first = ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo });
  const second = ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo });
  const firstToken = (await first).entry.token;
  await invalidateVertexAccessToken({ upstreamId: record.id, rejectedToken: firstToken, repo });
  expect((await second).entry.token).toBe(firstToken);
  expect((getState() as VertexUpstreamState).accessToken).toBeNull();

  const refreshed = await ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo });
  expect(refreshed.entry.token).toBe('ya29.token-2');
  expect(token).toHaveLength(2);

  // A delayed 401 for token-1 must not evict the freshly minted token-2.
  await invalidateVertexAccessToken({ upstreamId: record.id, rejectedToken: firstToken, repo });
  const stillFresh = await ensureVertexAccessToken({ upstreamId: record.id, credentials, fetcher, repo });
  expect(stillFresh.entry.token).toBe('ya29.token-2');
  expect((getState() as VertexUpstreamState).accessToken?.token).toBe('ya29.token-2');
  expect(token).toHaveLength(2);
});
