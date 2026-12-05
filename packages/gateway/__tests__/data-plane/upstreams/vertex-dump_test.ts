import { expect, test, vi } from 'vitest';

import { initDumpBroker, initDumpStore } from '../../../src/dump/registry.ts';
import type { DumpRecord, StoredDumpRecord } from '../../../src/dump/types.ts';
import { installDumpStubs } from '../../dump/test-fixtures.ts';
import { MOCKED_FETCH_EGRESS, requestApp, setupAppTest } from '../../test-utils/app.ts';
import { flushBackground } from '../../test-utils/background-tracker.ts';
import { initSocketDial } from '@floway-dev/platform';
import { withMockedFetch } from '@floway-dev/test-utils';

const MANUAL_MODELS = [
  { kind: 'chat', upstreamModelId: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {} } },
];

const sendControlPlane = (session: string, method: 'POST', body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', 'x-floway-session': session },
  body: JSON.stringify(body),
});

const geminiSseResponse = (replyText: string): Response => new Response(
  `data: ${JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text: replyText }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
  })}\n\n`,
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);

const serializeStoredDump = (record: StoredDumpRecord): string => {
  const decoder = new TextDecoder();
  return JSON.stringify(record, (_key, value: unknown) => (
    value instanceof Uint8Array ? decoder.decode(value) : value
  ));
};

const createServiceAccountPem = async (): Promise<{ pem: string; keySnippet: string }> => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const base64 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const wrapped = base64.replace(/.{64}/g, '$&\n');
  return {
    pem: `-----BEGIN PRIVATE KEY-----\n${wrapped}\n-----END PRIVATE KEY-----\n`,
    keySnippet: base64.slice(16, 64),
  };
};

test('authorized_user OAuth exchange uses outbound proxy config without entering dumps while inference is still recorded', async () => {
  const { repo, apiKey, adminSession } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

  const dialAttempts: Array<{ host: string; port: number }> = [];
  initSocketDial({
    connect: (host, port) => {
      dialAttempts.push({ host, port });
      return Promise.reject(new Error(`simulated proxy connect failure to ${host}:${port}`));
    },
    startTls: () => Promise.reject(new Error('unexpected TLS upgrade in proxy fallback test')),
  });
  await repo.proxies.insert({
    id: 'p_vertex_user',
    name: 'Vertex User Proxy',
    url: 'http://vertex-user-proxy.example.test:8080',
    dialTimeoutSeconds: null,
  });

  const refreshToken = '1//fake-authorized-user-refresh-token-secret';
  const clientSecret = 'GOCSPX-fake-authorized-user-client-secret';
  const accessToken = 'ya29.fake-authorized-user-access-token-secret';
  const credentials = JSON.stringify({
    type: 'authorized_user',
    client_id: 'vertex-dump-user-client.apps.googleusercontent.com',
    client_secret: clientSecret,
    refresh_token: refreshToken,
    quota_project_id: 'vertex-user-project',
  });

  const created = await requestApp('/api/upstreams', sendControlPlane(adminSession, 'POST', {
    kind: 'vertex',
    name: 'Vertex User Dump Test',
    hue: 210,
    config: { projectId: '', location: 'global', credentials },
    manual_models: MANUAL_MODELS,
    proxy_fallback_list: [{ id: 'p_vertex_user' }, { id: 'direct_fetch' }],
  }));
  expect(created.status).toBe(201);
  await flushBackground();

  let oauthCalls = 0;
  let inferenceCalls = 0;
  let oauthSawProxyDial = false;

  await withMockedFetch(async request => {
    if (request.url === 'https://oauth2.googleapis.com/token') {
      oauthCalls += 1;
      oauthSawProxyDial = dialAttempts.some(attempt => attempt.host === 'vertex-user-proxy.example.test' && attempt.port === 8080);
      const form = new URLSearchParams(await request.text());
      expect(form.get('grant_type')).toBe('refresh_token');
      expect(form.get('client_secret')).toBe(clientSecret);
      expect(form.get('refresh_token')).toBe(refreshToken);
      return Response.json({ access_token: accessToken, expires_in: 3600, token_type: 'Bearer' });
    }
    if (request.url.startsWith('https://aiplatform.googleapis.com/v1/projects/vertex-user-project/locations/global/publishers/google/models/gemini-2.5-pro:streamGenerateContent')) {
      inferenceCalls += 1;
      expect(request.headers.get('authorization')).toBe(`Bearer ${accessToken}`);
      expect(request.headers.get('x-goog-user-project')).toBe('vertex-user-project');
      return geminiSseResponse('authorized-user-vertex-reply');
    }
    throw new Error(`unexpected fetch url: ${request.url}`);
  }, async () => {
    const response = await requestApp('/v1beta/models/gemini-2.5-pro:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello authorized user vertex' }] }] }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { candidates: Array<{ content: { parts: Array<{ text: string }> } }> };
    expect(body.candidates[0]?.content.parts[0]?.text).toBe('authorized-user-vertex-reply');
  });

  await flushBackground();

  expect(oauthCalls).toBe(1);
  expect(inferenceCalls).toBe(1);
  expect(oauthSawProxyDial).toBe(true);
  expect(dumpStubs.stored).toHaveLength(1);

  const stored = dumpStubs.stored[0]!.record;
  const storedText = serializeStoredDump(stored);
  const wireResponse = await requestApp(`/api/dump/keys/${apiKey.id}/records/${stored.meta.id}`, {
    headers: { 'x-api-key': apiKey.key },
  });
  expect(wireResponse.status).toBe(200);
  const wireText = await wireResponse.text();
  const wire = JSON.parse(wireText) as DumpRecord;

  for (const serialized of [storedText, wireText]) {
    expect(serialized).not.toContain(refreshToken);
    expect(serialized).not.toContain(clientSecret);
    expect(serialized).not.toContain(accessToken);
    expect(serialized).not.toContain('oauth2.googleapis.com/token');
  }

  for (const capture of [stored.capture, wire.capture]) {
    expect(capture?.exchanges).toHaveLength(1);
    expect(capture?.exchanges[0]?.request.url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/vertex-user-project/locations/global/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
    expect(capture?.exchanges[0]?.request.headers).toContainEqual(['authorization', '[redacted]']);
    expect(capture?.exchanges[0]?.request.body.data).toContain('hello authorized user vertex');
    expect(capture?.exchanges[0]?.response?.status).toBe(200);
    expect(capture?.exchanges[0]?.response?.body.data).toContain('authorized-user-vertex-reply');
  }
  expect(stored.meta.status).toBe(200);
  expect(stored.meta.model).toBe('gemini-2.5-pro');
  expect(stored.meta.inputTokens).toBe(5);
  expect(stored.meta.outputTokens).toBe(3);
  expect(stored.meta.error).toBeNull();
});

test('service_account OAuth exchange uses outbound proxy config without entering dumps while inference is still recorded', async () => {
  const { repo, apiKey, adminSession } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

  const dialAttempts: Array<{ host: string; port: number }> = [];
  initSocketDial({
    connect: (host, port) => {
      dialAttempts.push({ host, port });
      return Promise.reject(new Error(`simulated proxy connect failure to ${host}:${port}`));
    },
    startTls: () => Promise.reject(new Error('unexpected TLS upgrade in proxy fallback test')),
  });
  await repo.proxies.insert({
    id: 'p_vertex_sa',
    name: 'Vertex SA Proxy',
    url: 'http://vertex-sa-proxy.example.test:8080',
    dialTimeoutSeconds: null,
  });

  const { pem, keySnippet } = await createServiceAccountPem();
  const accessToken = 'ya29.fake-service-account-access-token-secret';
  const credentials = JSON.stringify({
    type: 'service_account',
    project_id: 'vertex-sa-project',
    private_key_id: 'sa-dump-test-key',
    private_key: pem,
    client_email: 'floway-sa@vertex-sa-project.iam.gserviceaccount.com',
    client_id: '123456789012345678901',
    token_uri: 'https://oauth2.googleapis.com/token',
  });

  const created = await requestApp('/api/upstreams', sendControlPlane(adminSession, 'POST', {
    kind: 'vertex',
    name: 'Vertex SA Dump Test',
    hue: 210,
    config: { projectId: '', location: 'global', credentials },
    manual_models: MANUAL_MODELS,
    proxy_fallback_list: [{ id: 'p_vertex_sa' }, { id: 'direct_fetch' }],
  }));
  expect(created.status).toBe(201);
  await flushBackground();

  let oauthCalls = 0;
  let inferenceCalls = 0;
  let oauthSawProxyDial = false;
  let capturedAssertion = '';

  await withMockedFetch(async request => {
    if (request.url === 'https://oauth2.googleapis.com/token') {
      oauthCalls += 1;
      oauthSawProxyDial = dialAttempts.some(attempt => attempt.host === 'vertex-sa-proxy.example.test' && attempt.port === 8080);
      const form = new URLSearchParams(await request.text());
      expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
      capturedAssertion = form.get('assertion') ?? '';
      expect(capturedAssertion.split('.')).toHaveLength(3);
      return Response.json({ access_token: accessToken, expires_in: 3600, token_type: 'Bearer' });
    }
    if (request.url.startsWith('https://aiplatform.googleapis.com/v1/projects/vertex-sa-project/locations/global/publishers/google/models/gemini-2.5-pro:streamGenerateContent')) {
      inferenceCalls += 1;
      expect(request.headers.get('authorization')).toBe(`Bearer ${accessToken}`);
      expect(request.headers.get('x-goog-user-project')).toBeNull();
      return geminiSseResponse('service-account-vertex-reply');
    }
    throw new Error(`unexpected fetch url: ${request.url}`);
  }, async () => {
    const response = await requestApp('/v1beta/models/gemini-2.5-pro:generateContent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello service account vertex' }] }] }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { candidates: Array<{ content: { parts: Array<{ text: string }> } }> };
    expect(body.candidates[0]?.content.parts[0]?.text).toBe('service-account-vertex-reply');
  });

  await flushBackground();

  expect(oauthCalls).toBe(1);
  expect(inferenceCalls).toBe(1);
  expect(oauthSawProxyDial).toBe(true);
  expect(capturedAssertion).not.toBe('');
  const assertionSignature = capturedAssertion.split('.')[2]!;
  expect(dumpStubs.stored).toHaveLength(1);

  const stored = dumpStubs.stored[0]!.record;
  const storedText = serializeStoredDump(stored);
  const wireResponse = await requestApp(`/api/dump/keys/${apiKey.id}/records/${stored.meta.id}`, {
    headers: { 'x-api-key': apiKey.key },
  });
  expect(wireResponse.status).toBe(200);
  const wireText = await wireResponse.text();
  const wire = JSON.parse(wireText) as DumpRecord;

  for (const serialized of [storedText, wireText]) {
    expect(serialized).not.toContain(capturedAssertion);
    expect(serialized).not.toContain(assertionSignature);
    expect(serialized).not.toContain(keySnippet);
    expect(serialized).not.toContain(accessToken);
    expect(serialized).not.toContain('oauth2.googleapis.com/token');
  }

  for (const capture of [stored.capture, wire.capture]) {
    expect(capture?.exchanges).toHaveLength(1);
    expect(capture?.exchanges[0]?.request.url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/vertex-sa-project/locations/global/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
    expect(capture?.exchanges[0]?.request.headers).toContainEqual(['authorization', '[redacted]']);
    expect(capture?.exchanges[0]?.request.body.data).toContain('hello service account vertex');
    expect(capture?.exchanges[0]?.response?.status).toBe(200);
    expect(capture?.exchanges[0]?.response?.body.data).toContain('service-account-vertex-reply');
  }
  expect(stored.meta.status).toBe(200);
  expect(stored.meta.model).toBe('gemini-2.5-pro');
  expect(stored.meta.inputTokens).toBe(5);
  expect(stored.meta.outputTokens).toBe(3);
  expect(stored.meta.error).toBeNull();
});

test('Vertex OAuth failure does not capture the exchange or leak raw upstream response bodies into dumps, responses, or logs', async () => {
  const { repo, apiKey, adminSession } = await setupAppTest();
  await repo.upstreams.deleteAll();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);

  const refreshToken = '1//fake-failing-oauth-refresh-token';
  const clientSecret = 'GOCSPX-fake-failing-oauth-client-secret';
  const credentials = JSON.stringify({
    type: 'authorized_user',
    client_id: 'vertex-dump-fail-client.apps.googleusercontent.com',
    client_secret: clientSecret,
    refresh_token: refreshToken,
    quota_project_id: 'vertex-fail-project',
  });

  const created = await requestApp('/api/upstreams', sendControlPlane(adminSession, 'POST', {
    kind: 'vertex',
    name: 'Vertex Failure Dump Test',
    hue: 210,
    config: { projectId: '', location: 'global', credentials },
    manual_models: MANUAL_MODELS,
    proxy_fallback_list: MOCKED_FETCH_EGRESS,
  }));
  expect(created.status).toBe(201);
  await flushBackground();

  const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const rawJsonSecret = 'RAW_OAUTH_UPSTREAM_JSON_BODY_SECRET';
    const rawHtmlSecret = 'RAW_OAUTH_UPSTREAM_HTML_BODY_SECRET';
    const responses = [
      () => Response.json({ error: 'invalid_grant', error_description: rawJsonSecret }, { status: 400 }),
      () => new Response(`<html>${rawHtmlSecret}</html>`, { status: 502, headers: { 'content-type': 'text/html' } }),
    ];

    const expectedReasons = [
      'Google OAuth token exchange failed with HTTP 400 (invalid_grant)',
      'Google OAuth token exchange failed with HTTP 502',
    ];

    for (let index = 0; index < responses.length; index += 1) {
      let responseText = '';
      await withMockedFetch(async request => {
        expect(request.url).toBe('https://oauth2.googleapis.com/token');
        return responses[index]!();
      }, async () => {
        const response = await requestApp('/v1beta/models/gemini-2.5-pro:generateContent', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'trigger oauth error' }] }] }),
        });
        expect(response.status).toBe(500);
        responseText = await response.text();
      });

      await flushBackground();

      const stored = dumpStubs.stored[index]!.record;
      expect(stored.capture?.exchanges).toHaveLength(0);
      expect(stored.meta.error).toEqual({ kind: 'failed', reason: expectedReasons[index] });

      const storedText = serializeStoredDump(stored);
      const wireResponse = await requestApp(`/api/dump/keys/${apiKey.id}/records/${stored.meta.id}`, {
        headers: { 'x-api-key': apiKey.key },
      });
      expect(wireResponse.status).toBe(200);
      const wireText = await wireResponse.text();

      const loggedText = JSON.stringify([...consoleErrorSpy.mock.calls, ...consoleWarnSpy.mock.calls]);
      for (const output of [responseText, storedText, wireText, loggedText]) {
        expect(output).not.toContain(rawJsonSecret);
        expect(output).not.toContain(rawHtmlSecret);
        expect(output).not.toContain(refreshToken);
        expect(output).not.toContain(clientSecret);
        expect(output).not.toContain('oauth2.googleapis.com/token');
      }
    }
  } finally {
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  }
});
