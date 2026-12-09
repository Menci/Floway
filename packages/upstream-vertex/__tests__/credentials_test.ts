import { expect, test } from 'vitest';

import { recordingFetcher, serviceAccountKeyPair, userCredentials, vertexRecord, vertexRuntimeRepo } from './fixtures.ts';
import {
  acquireVertexAccessToken,
  credentialsRequestHeaders,
  invalidateVertexAccessToken,
  parseVertexCredentials,
  VertexTokenExchangeError,
} from '../src/credentials.ts';
import { readVertexUpstreamState, type VertexUpstreamState } from '../src/state.ts';
import { getHeader } from '@floway-dev/pipeline';
import { stubUpstreamRuntimeRepo } from '@floway-dev/test-utils';
import type { OAuthDetach } from '@floway-dev/upstream';

const base64UrlDecode = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(Buffer.from(value, 'base64url'));

const immediateDetach: OAuthDetach = worker => {
  void worker();
};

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
  expect(credentialsRequestHeaders(credentials, 'fallback-project')).toEqual([['x-goog-user-project', 'quota-project']]);

  const noQuota = parseVertexCredentials(userCredentials({ refresh_token: 'rt-no-quota', quota_project_id: undefined }));
  expect(credentialsRequestHeaders(noQuota, 'configured-project')).toEqual([['x-goog-user-project', 'configured-project']]);

  const legacyTokenUri = parseVertexCredentials(userCredentials({ token_uri: 'https://accounts.google.com/o/oauth2/token' }));
  expect(legacyTokenUri.tokenUri).toBe('https://accounts.google.com/o/oauth2/token');
});

test('malformed and unsupported credential documents are refused', () => {
  expect(() => parseVertexCredentials('{"type":"external_account","audience":"x"}')).toThrow();
  expect(() => parseVertexCredentials('not json')).toThrow();
  expect(() => parseVertexCredentials('[]')).toThrow();
  expect(() => parseVertexCredentials(userCredentials({ refresh_token: '' }))).toThrow();
  expect(() => parseVertexCredentials(userCredentials({ token_uri: 'https://evil.example.com/token' }))).toThrow();
  expect(() => parseVertexCredentials(userCredentials({ token_uri: 'https://oauth2.googleapis.com/token?foo=bar' }))).toThrow();
  expect(() => parseVertexCredentials(userCredentials({ universe_domain: 'example.com' }))).toThrow();
  expect(() => parseVertexCredentials(JSON.stringify({ type: 'service_account', client_email: 'a@b', private_key: 'not a key' }))).toThrow();
  expect(() => parseVertexCredentials(JSON.stringify({ type: 'service_account', client_email: 'a@b', private_key: '-----BEGIN PRIVATE KEY-----\n   \n-----END PRIVATE KEY-----' }))).toThrow();
});

test('a user credential exchanges once, persists into state_json, hydrates across a cold isolate, and invalidates L1 on version change', async () => {
  const raw = userCredentials({ refresh_token: 'rt-exchange' });
  const record = vertexRecord({ projectId: 'quota-project', location: 'global', credentials: raw });
  const { repo, getState, getByIdCount, setVersion } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);
  const { fetcher, token } = recordingFetcher();

  const [first, second] = await Promise.all([
    acquireVertexAccessToken({ upstreamId: record.id, version: record.version, credentials, fetcher, repo, detach: immediateDetach }),
    acquireVertexAccessToken({ upstreamId: record.id, version: record.version, credentials, fetcher, repo, detach: immediateDetach }),
  ]);
  const third = await acquireVertexAccessToken({ upstreamId: record.id, version: record.version, credentials, fetcher, repo, detach: immediateDetach });

  expect([first.token, second.token, third.token]).toEqual(['ya29.token-1', 'ya29.token-1', 'ya29.token-1']);
  expect(first.freshlyMinted).toBe(true);
  expect(third.freshlyMinted).toBe(false);
  expect(token).toHaveLength(1);
  expect(getByIdCount()).toBe(1);
  expect(token[0]!.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
  expect(Object.fromEntries(new URLSearchParams(token[0]!.body))).toEqual({
    grant_type: 'refresh_token',
    client_id: 'client-id.apps.googleusercontent.com',
    client_secret: 'client-secret',
    refresh_token: 'rt-exchange',
  });

  const persisted = getState() as VertexUpstreamState;
  expect(persisted.accessToken?.token).toBe('ya29.token-1');

  const coldRecord = vertexRecord({ projectId: 'quota-project', location: 'global', credentials: raw }, undefined, persisted);
  const { repo: coldRepo } = vertexRuntimeRepo(coldRecord);
  const hydrated = await acquireVertexAccessToken({ upstreamId: coldRecord.id, version: coldRecord.version, credentials, fetcher, repo: coldRepo, detach: immediateDetach });
  expect(hydrated.token).toBe('ya29.token-1');
  expect(hydrated.freshlyMinted).toBe(false);
  expect(token).toHaveLength(1);

  // Incrementing version misses L1 even within the 60s in-process TTL.
  setVersion(2, null);
  const afterVersionBump = await acquireVertexAccessToken({ upstreamId: record.id, version: 2, credentials, fetcher, repo, detach: immediateDetach });
  expect(afterVersionBump.token).toBe('ya29.token-2');
  expect(afterVersionBump.freshlyMinted).toBe(true);
  expect(token).toHaveLength(2);
  expect(getByIdCount()).toBe(2);
});

test('a service account signs an RS256 JWT bearer assertion with kid for the cloud-platform scope', async () => {
  const { credentials: raw, privateKeyId, publicKey } = await serviceAccountKeyPair();
  const record = vertexRecord({ projectId: 'sa-project', location: 'global', credentials: raw });
  const { repo } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);
  expect(credentialsRequestHeaders(credentials, 'sa-project')).toEqual([]);
  const { fetcher, token } = recordingFetcher();

  const before = Math.floor(Date.now() / 1000);
  const lease = await acquireVertexAccessToken({ upstreamId: record.id, version: record.version, credentials, fetcher, repo, detach: immediateDetach });
  expect(lease.token).toBe('ya29.token-1');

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

test('a refused exchange preserves full Google status, headers, parsed body, and dialStartedAt without caching', async () => {
  const raw = userCredentials({ refresh_token: 'rt-revoked' });
  const record = vertexRecord({ projectId: 'quota-project', location: 'global', credentials: raw });
  const { repo } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);
  const errorPayload = { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' };
  const rawBody = JSON.stringify(errorPayload);
  let calls = 0;
  const fetcher = () => {
    calls += 1;
    return Promise.resolve(new Response(rawBody, {
      status: 400,
      headers: { 'content-type': 'application/json', 'x-google-trace': 'trace-1' },
    }));
  };

  const failure = await acquireVertexAccessToken({ upstreamId: record.id, version: record.version, credentials, fetcher, repo, detach: immediateDetach })
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(VertexTokenExchangeError);
  const tokenError = failure as VertexTokenExchangeError;
  expect(tokenError.status).toBe(400);
  expect(tokenError.headers.get('x-google-trace')).toBe('trace-1');
  expect(tokenError.body).toEqual({ kind: 'json', value: errorPayload });
  expect(typeof tokenError.dialStartedAt).toBe('number');
  expect(tokenError.message).toContain('invalid_grant');
  expect(tokenError.message).toContain('Token has been expired or revoked.');

  const outcome = tokenError.toErrorResponse();
  expect(outcome['outbound.http.head'].ok).toBe(true);
  if (outcome['outbound.http.head'].ok) {
    expect(outcome['outbound.http.head'].value.status).toBe(400);
    expect(getHeader(outcome['outbound.http.head'].value.headers, 'x-google-trace')).toBe('trace-1');
  }
  expect(outcome['outbound.http.dialStartedAt']).toBe(tokenError.dialStartedAt);
  expect(outcome.response.ok).toBe(false);
  if (!outcome.response.ok) {
    expect(outcome.response.error).toEqual({
      kind: 'raw',
      body: { kind: 'json', value: errorPayload },
    });
  }

  const withoutDial = new VertexTokenExchangeError(502, { kind: 'text', text: 'bad gateway' }, new Headers()).toErrorResponse();
  expect('outbound.http.dialStartedAt' in withoutDial).toBe(false);
  expect(withoutDial.response.ok).toBe(false);
  if (!withoutDial.response.ok) {
    expect(withoutDial.response.error).toEqual({
      kind: 'raw',
      body: { kind: 'text', text: 'bad gateway' },
    });
  }

  await expect(acquireVertexAccessToken({ upstreamId: record.id, version: record.version, credentials, fetcher, repo, detach: immediateDetach }))
    .rejects.toThrow(VertexTokenExchangeError);
  expect(calls).toBe(2);
});

test('non-JSON or malformed token payloads preserve original error cause and response body', async () => {
  const raw = userCredentials({ refresh_token: 'rt-bad-payload' });
  const record = vertexRecord({ projectId: 'quota-project', location: 'global', credentials: raw });
  const { repo } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);

  const nonJson = await acquireVertexAccessToken({
    upstreamId: record.id,
    version: record.version,
    credentials,
    fetcher: () => Promise.resolve(new Response('<html>bad gateway</html>', { status: 200 })),
    repo,
    detach: immediateDetach,
  }).catch((error: unknown) => error);
  expect(nonJson).toBeInstanceOf(Error);
  expect((nonJson as Error).message).toContain('<html>bad gateway</html>');
  expect((nonJson as Error).cause).toBeInstanceOf(SyntaxError);

  await expect(acquireVertexAccessToken({
    upstreamId: record.id,
    version: record.version,
    credentials,
    fetcher: () => Promise.resolve(Response.json({ access_token: 'ya29.bad', expires_in: 0, token_type: 'Bearer' })),
    repo,
    detach: immediateDetach,
  })).rejects.toThrow();
});

test('invalidating a rejected token clears both isolate and persisted state without evicting a newer token', async () => {
  const raw = userCredentials({ refresh_token: 'rt-race' });
  const record = vertexRecord({ projectId: 'quota-project', location: 'global', credentials: raw });
  const { repo, getState } = vertexRuntimeRepo(record);
  const credentials = parseVertexCredentials(raw);
  const { fetcher, token } = recordingFetcher();

  await invalidateVertexAccessToken({ upstreamId: record.id, rejectedToken: 'ya29.missing', repo });
  expect(getState()).toBeNull();

  const firstLease = await acquireVertexAccessToken({ upstreamId: record.id, version: record.version, credentials, fetcher, repo, detach: immediateDetach });
  await firstLease.invalidate();
  expect((getState() as VertexUpstreamState).accessToken).toBeNull();

  const refreshed = await acquireVertexAccessToken({ upstreamId: record.id, version: record.version, credentials, fetcher, repo, detach: immediateDetach });
  expect(refreshed.token).toBe('ya29.token-2');
  expect(token).toHaveLength(2);

  await firstLease.invalidate();
  const stillFresh = await acquireVertexAccessToken({ upstreamId: record.id, version: record.version, credentials, fetcher, repo, detach: immediateDetach });
  expect(stillFresh.token).toBe('ya29.token-2');
  expect((getState() as VertexUpstreamState).accessToken?.token).toBe('ya29.token-2');
  expect(token).toHaveLength(2);

  const failingRepo = stubUpstreamRuntimeRepo({
    upstreams: {
      ...repo.upstreams,
      saveState: () => Promise.reject(new Error('storage offline')),
    },
  });
  await expect(invalidateVertexAccessToken({ upstreamId: record.id, rejectedToken: 'ya29.token-2', repo: failingRepo }))
    .rejects.toThrow('storage offline');
});

test('readVertexUpstreamState rejects missing accessToken and undefined', () => {
  expect(() => readVertexUpstreamState({})).toThrow(TypeError);
  expect(() => readVertexUpstreamState(undefined)).toThrow(TypeError);
});
