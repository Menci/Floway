import { test } from 'vitest';

import { MOCKED_FETCH_EGRESS, requestApp, setupAppTest } from '../../test-utils/app.ts';
import { flushBackground } from '../../test-utils/background-tracker.ts';
import { assertEquals } from '@floway-dev/test-utils';

type JsonObject = Record<string, any>;

const credentials = JSON.stringify({
  type: 'authorized_user',
  client_id: 'client-id.apps.googleusercontent.com',
  client_secret: 'client-secret',
  refresh_token: 'refresh-token',
  quota_project_id: 'quota-project',
});

const manualModels = [
  { kind: 'chat', upstreamModelId: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {}, openaiChatCompletions: {} } },
  { kind: 'chat', upstreamModelId: 'claude-sonnet-4-5@20250929', publicModelId: 'claude-sonnet-4-5', endpoints: { anthropicMessages: {} } },
];

const createBody = (overrides: Record<string, unknown> = {}) => ({
  kind: 'vertex',
  name: 'Vertex AI',
  hue: 210,
  config: { projectId: '', location: 'global', credentials },
  manual_models: manualModels,
  proxy_fallback_list: MOCKED_FETCH_EGRESS,
  ...overrides,
});

const send = (session: string, method: 'POST' | 'PATCH', body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', 'x-floway-session': session },
  body: JSON.stringify(body),
});

test('POST /api/upstreams creates a Vertex upstream from application default credentials', async () => {
  const { repo, adminSession } = await setupAppTest();
  await repo.upstreams.deleteAll();

  const response = await requestApp('/api/upstreams', send(adminSession, 'POST', createBody()));
  assertEquals(response.status, 201);
  const created = (await response.json()) as JsonObject;

  // The credential stays server-side; the project came from the document.
  assertEquals(created.kind, 'vertex');
  assertEquals(created.config, { projectId: 'quota-project', location: 'global', credentialsSet: true });
  assertEquals(created.manual_models.map((model: JsonObject) => model.upstreamModelId), ['gemini-2.5-pro', 'claude-sonnet-4-5@20250929']);

  const stored = await repo.upstreams.getById(created.id);
  assertEquals(stored?.config, { projectId: 'quota-project', location: 'global', credentials });
  // The catalog is the manual models, published in the same save without a fetch.
  assertEquals(stored?.modelsCache.lastError, null);
  assertEquals(typeof stored?.modelsCache.fetchedAt, 'number');
  const models = await repo.upstreamModels.listByUpstream(created.id);
  assertEquals(models.map(entry => [entry.source, entry.model.id]).toSorted(), [['manual', 'claude-sonnet-4-5'], ['manual', 'gemini-2.5-pro']]);
  await flushBackground();
});

test('PATCH /api/upstreams keeps the stored credentials when the patch omits them', async () => {
  const { repo, adminSession } = await setupAppTest();
  await repo.upstreams.deleteAll();
  const created = (await (await requestApp('/api/upstreams', send(adminSession, 'POST', createBody()))).json()) as JsonObject;
  await flushBackground();

  const response = await requestApp(`/api/upstreams/${created.id}`, send(adminSession, 'PATCH', {
    config: { projectId: 'quota-project', location: 'us-east5', credentialsSet: true },
  }));

  assertEquals(response.status, 200);
  // A full editor reads the stored credential back, as it does an API key.
  assertEquals(((await response.json()) as JsonObject).config, { projectId: 'quota-project', location: 'us-east5', credentials });
  assertEquals((await repo.upstreams.getById(created.id))?.config, { projectId: 'quota-project', location: 'us-east5', credentials });
  await flushBackground();
});

test('Vertex persisted access token state is redacted on list, survives location edits, and resets on credential change', async () => {
  const { repo, adminSession } = await setupAppTest();
  await repo.upstreams.deleteAll();
  const created = (await (await requestApp('/api/upstreams', send(adminSession, 'POST', createBody()))).json()) as JsonObject;
  await flushBackground();

  const expiresAt = Date.now() + 3_600_000;
  await repo.upstreams.saveState(created.id, () => ({ accessToken: { token: 'ya29.secret-bearer', expiresAt } }));

  const listResponse = await requestApp('/api/upstreams', { headers: { 'x-floway-session': adminSession } });
  assertEquals(listResponse.status, 200);
  const listed = ((await listResponse.json()) as JsonObject[]).find(item => item.id === created.id);
  assertEquals(listed?.state, { accessToken: { expiresAt } });

  // Changing location keeps the cached token bound to the same credentials.
  const locationPatch = await requestApp(`/api/upstreams/${created.id}`, send(adminSession, 'PATCH', {
    config: { projectId: 'quota-project', location: 'us-east5', credentials },
  }));
  assertEquals(locationPatch.status, 200);
  assertEquals((await repo.upstreams.getById(created.id))?.state, { accessToken: { token: 'ya29.secret-bearer', expiresAt } });

  // Replacing credentials clears persisted token state.
  const rotatedCredentials = JSON.stringify({
    type: 'authorized_user',
    client_id: 'client-id.apps.googleusercontent.com',
    client_secret: 'client-secret',
    refresh_token: 'refresh-token-rotated',
    quota_project_id: 'quota-project',
  });
  const credentialPatch = await requestApp(`/api/upstreams/${created.id}`, send(adminSession, 'PATCH', {
    config: { projectId: 'quota-project', location: 'us-east5', credentials: rotatedCredentials },
  }));
  assertEquals(credentialPatch.status, 200);
  assertEquals((await repo.upstreams.getById(created.id))?.state, null);
  await flushBackground();
});

test('POST /api/upstreams refuses Vertex configs the upstream cannot serve', async () => {
  const { repo, adminSession } = await setupAppTest();
  await repo.upstreams.deleteAll();

  const cases: Array<[Record<string, unknown>, string]> = [
    [{ config: { projectId: 'my-project', location: 'global' } }, 'credentials is required'],
    [{ config: { projectId: 'my-project', location: 'global', credentials: '{"type":"external_account"}' } }, 'type must be authorized_user or service_account'],
    [{ manual_models: [{ kind: 'chat', upstreamModelId: 'gemini-2.5-pro', endpoints: { openaiResponses: {} } }] }, 'declares openaiResponses'],
    [{ manual_models: [{ kind: 'chat', upstreamModelId: 'google/gemini-2.5-pro', endpoints: { anthropicMessages: {} } }] }, 'is published by google, not anthropic'],
  ];
  for (const [overrides, message] of cases) {
    const response = await requestApp('/api/upstreams', send(adminSession, 'POST', createBody(overrides)));
    assertEquals(response.status, 400);
    const body = (await response.json()) as { error: string };
    assertEquals(body.error.includes(message), true, `${body.error} should include ${message}`);
  }
  assertEquals((await repo.upstreams.list()).length, 0);
});
