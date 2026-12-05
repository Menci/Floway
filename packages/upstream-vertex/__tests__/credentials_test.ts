import { expect, test } from 'vitest';

import { recordingFetcher, serviceAccountKeyPair, userCredentials } from './fixtures.ts';
import { credentialsRequestHeaders, forgetVertexAccessToken, parseVertexCredentials, VertexTokenExchangeError, vertexAccessToken } from '../src/credentials.ts';

const base64UrlDecode = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(Buffer.from(value, 'base64url'));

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
});

test('credential documents the gateway cannot use alone are refused by name', () => {
  expect(() => parseVertexCredentials('{"type":"external_account","audience":"x"}'))
    .toThrow('type must be authorized_user or service_account, got external_account');
  expect(() => parseVertexCredentials('{"type":"impersonated_service_account"}'))
    .toThrow('got impersonated_service_account');
  expect(() => parseVertexCredentials('not json')).toThrow('must be the JSON document of application_default_credentials.json');
  expect(() => parseVertexCredentials('[]')).toThrow('must be a JSON object');
  expect(() => parseVertexCredentials(userCredentials({ refresh_token: '' }))).toThrow('refresh_token must be a non-empty string');
  expect(() => parseVertexCredentials(userCredentials({ token_uri: 'http://oauth2.googleapis.com/token' }))).toThrow('token_uri must be an https URL');
  expect(() => parseVertexCredentials(userCredentials({ universe_domain: 'example.com' }))).toThrow('universe_domain example.com is not supported');
  expect(() => parseVertexCredentials(JSON.stringify({ type: 'service_account', client_email: 'a@b', private_key: 'not a key' })))
    .toThrow('private_key must be a PKCS #8 PEM key');
  expect(() => parseVertexCredentials(JSON.stringify({ type: 'service_account', client_email: 'a@b', private_key: '-----BEGIN PRIVATE KEY-----\n   \n-----END PRIVATE KEY-----' })))
    .toThrow('private_key must be a PKCS #8 PEM key');
});

test('a user credential exchanges its refresh token once and serves the cached token after', async () => {
  const credentials = parseVertexCredentials(userCredentials({ refresh_token: 'rt-exchange' }));
  const { fetcher, token } = recordingFetcher();

  const [first, second] = await Promise.all([vertexAccessToken(credentials, fetcher), vertexAccessToken(credentials, fetcher)]);
  const third = await vertexAccessToken(credentials, fetcher);

  expect([first, second, third]).toEqual(['ya29.token-1', 'ya29.token-1', 'ya29.token-1']);
  expect(token).toHaveLength(1);
  expect(token[0]!.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
  expect(Object.fromEntries(new URLSearchParams(token[0]!.body))).toEqual({
    grant_type: 'refresh_token',
    client_id: 'client-id.apps.googleusercontent.com',
    client_secret: 'client-secret',
    refresh_token: 'rt-exchange',
  });
});

test('a service account signs an RS256 JWT bearer assertion for the cloud-platform scope', async () => {
  const { credentials: raw, publicKey } = await serviceAccountKeyPair();
  const credentials = parseVertexCredentials(raw);
  expect(credentialsRequestHeaders(credentials)).toEqual([]);
  const { fetcher, token } = recordingFetcher();

  const before = Math.floor(Date.now() / 1000);
  expect(await vertexAccessToken(credentials, fetcher)).toBe('ya29.token-1');

  const form = new URLSearchParams(token[0]!.body);
  expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header, claims, signature] = form.get('assertion')!.split('.') as [string, string, string];
  expect(JSON.parse(new TextDecoder().decode(base64UrlDecode(header)))).toEqual({ alg: 'RS256', typ: 'JWT' });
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

test('a refused exchange surfaces status and known OAuth error code without raw upstream body, and is not cached', async () => {
  const credentials = parseVertexCredentials(userCredentials({ refresh_token: 'rt-revoked' }));
  let calls = 0;
  const fetcher = () => {
    calls += 1;
    return Promise.resolve(Response.json(
      { error: 'invalid_grant', error_description: 'Token has been expired or revoked. secret-raw-detail' },
      { status: 400 },
    ));
  };

  const failure = await vertexAccessToken(credentials, fetcher).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(VertexTokenExchangeError);
  expect((failure as VertexTokenExchangeError).status).toBe(400);
  expect((failure as VertexTokenExchangeError).errorCode).toBe('invalid_grant');
  expect((failure as Error).message).toBe('Google OAuth token exchange failed with HTTP 400 (invalid_grant)');
  expect((failure as Error).message).not.toContain('secret-raw-detail');
  expect((failure as Error).message).not.toContain('expired or revoked');
  expect('body' in (failure as object)).toBe(false);

  await expect(vertexAccessToken(credentials, fetcher)).rejects.toThrow(VertexTokenExchangeError);
  expect(calls).toBe(2);
});

test('OAuth errors with unknown codes, raw text, or non-JSON 200 responses never expose raw upstream bodies', async () => {
  const unknownCodeCreds = parseVertexCredentials(userCredentials({ refresh_token: 'rt-unknown-code' }));
  const unknownCodeError = await vertexAccessToken(unknownCodeCreds, () =>
    Promise.resolve(Response.json({ error: 'echoed_refresh_token_secret', error_description: 'raw-detail' }, { status: 400 }))).catch((error: unknown) => error);
  expect(unknownCodeError).toBeInstanceOf(VertexTokenExchangeError);
  expect((unknownCodeError as VertexTokenExchangeError).errorCode).toBeUndefined();
  expect((unknownCodeError as Error).message).toBe('Google OAuth token exchange failed with HTTP 400');
  expect((unknownCodeError as Error).message).not.toContain('echoed_refresh_token_secret');
  expect((unknownCodeError as Error).message).not.toContain('raw-detail');

  const htmlCreds = parseVertexCredentials(userCredentials({ refresh_token: 'rt-html-error' }));
  const htmlError = await vertexAccessToken(htmlCreds, () =>
    Promise.resolve(new Response('<html>RAW_UPSTREAM_HTML_SECRET</html>', { status: 502 }))).catch((error: unknown) => error);
  expect(htmlError).toBeInstanceOf(VertexTokenExchangeError);
  expect((htmlError as VertexTokenExchangeError).errorCode).toBeUndefined();
  expect((htmlError as Error).message).toBe('Google OAuth token exchange failed with HTTP 502');
  expect((htmlError as Error).message).not.toContain('RAW_UPSTREAM_HTML_SECRET');

  const nonJsonCreds = parseVertexCredentials(userCredentials({ refresh_token: 'rt-non-json-200' }));
  const nonJsonError = await vertexAccessToken(nonJsonCreds, () =>
    Promise.resolve(new Response('access_token=ya29.raw-non-json-secret', { status: 200 }))).catch((error: unknown) => error);
  expect(nonJsonError).toBeInstanceOf(Error);
  expect((nonJsonError as Error).message).toBe('Google OAuth token exchange returned a body that is not JSON');
  expect((nonJsonError as Error).cause).toBeUndefined();
  expect(String(nonJsonError)).not.toContain('ya29.raw-non-json-secret');
});

test('non-positive or non-finite expires_in is rejected', async () => {
  const credentials = parseVertexCredentials(userCredentials({ refresh_token: 'rt-bad-expiry' }));
  const fetcher = () => Promise.resolve(Response.json({ access_token: 'ya29.bad', expires_in: 0, token_type: 'Bearer' }));
  await expect(vertexAccessToken(credentials, fetcher)).rejects.toThrow('no access_token and expires_in');
});

test('forgetting a stale token does not resurrect it from coalesced waiters or evict a newer token', async () => {
  const credentials = parseVertexCredentials(userCredentials({ refresh_token: 'rt-race' }));
  const { fetcher, token } = recordingFetcher();

  const first = vertexAccessToken(credentials, fetcher);
  const second = vertexAccessToken(credentials, fetcher);
  const firstToken = await first;
  // Evict right after the first waiter resumes, before the second waiter settles.
  forgetVertexAccessToken(credentials, firstToken);
  expect(await second).toBe(firstToken);

  // The next request must mint anew rather than seeing the evicted token restored.
  const refreshed = await vertexAccessToken(credentials, fetcher);
  expect(refreshed).toBe('ya29.token-2');
  expect(token).toHaveLength(2);

  // A delayed 401 for token-1 must not evict the freshly minted token-2.
  forgetVertexAccessToken(credentials, firstToken);
  expect(await vertexAccessToken(credentials, fetcher)).toBe('ya29.token-2');
  expect(token).toHaveLength(2);
});
