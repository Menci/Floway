import { test } from 'vitest';

import { assertOllamaUpstreamRecord, ollamaUpstreamPlugin } from '../src/index.ts';
import { ollamaRequestHeaders } from '../src/pipelines/common/lib/headers.ts';
import { getHeader } from '@floway-dev/http';
import { asEntry } from '@floway-dev/pipeline';
import {
  assertEquals,
  assertThrows,
  createTestHostScope,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import { directFetcher, toUpstreamSnapshot, type UpstreamRecord } from '@floway-dev/upstream';

const baseRecord: UpstreamRecord = {
  id: 'up_ollama_test',
  kind: 'ollama',
  name: 'Ollama',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-19T00:00:00.000Z',
  updatedAt: '2026-06-19T00:00:00.000Z',
  config: {
    baseUrl: 'https://ollama.com',
    apiKey: 'ollama_test',
  },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

test('Authorization header is wrapped in Secret when apiKey is configured and omitted when absent (local daemon)', async () => {
  const { config: authed } = assertOllamaUpstreamRecord(baseRecord);
  assertThrows(() => getHeader(ollamaRequestHeaders(authed, 'application/json'), 'Authorization'), TypeError);

  const localRecord: UpstreamRecord = {
    ...baseRecord,
    config: { baseUrl: 'http://127.0.0.1:11434' },
  };
  const { config: local } = assertOllamaUpstreamRecord(localRecord);
  assertEquals(getHeader(ollamaRequestHeaders(local, 'application/json'), 'Authorization'), undefined);

  let auth: string | null = 'present';
  const entry = asEntry(ollamaUpstreamPlugin.pipelines.openaiChatCompletions!);
  await withMockedFetch(
    request => {
      auth = request.headers.get('Authorization');
      return sseResponse();
    },
    async () => {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        {
          'http.headers': [['x-client-header', 'dropped']],
          upstream: toUpstreamSnapshot(localRecord),
          model: stubUpstreamModel({ upstreamModelId: 'llama3' }),
          payload: { model: 'llama3', messages: [{ role: 'user', content: 'hi' }] },
        },
        { services: stubUpstreamServices({ fetcher: async () => directFetcher }) },
      );
      await call;
      host.abort(call).discard();
      host.close();
      await settle();
      assertEquals(errors, []);
    },
  );
  assertEquals(auth, null);
});
