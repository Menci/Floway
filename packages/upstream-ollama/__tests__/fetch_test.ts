import { test } from 'vitest';

import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaUpstreamPlugin } from '../src/index.ts';
import { ollamaRequestHeaders } from '../src/pipelines/common/lib/headers.ts';
import { getHeader } from '@floway-dev/http';
import { asEntry } from '@floway-dev/pipeline';
import {
  assertEquals,
  assertExists,
  assertThrows,
  collectManagedStream,
  createTestHostScope,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamRecord,
} from '@floway-dev/upstream';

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

test('Authorization header is omitted entirely when apiKey is absent (local daemon)', async () => {
  const localRecord: UpstreamRecord = {
    ...baseRecord,
    config: { baseUrl: 'http://127.0.0.1:11434' },
  };
  let auth: string | null = 'present';
  await withMockedFetch(
    request => {
      auth = request.headers.get('Authorization');
      return sseResponse();
    },
    async () => {
      const pipeline = ollamaUpstreamPlugin.pipelines.openaiChatCompletions;
      assertExists(pipeline);
      const space = upstreamOperationFacts<'openaiChatCompletions'>();
      const dispatch = space.defineStage({
        name: 'test-mount:openaiChatCompletions',
        request: { needs: upstreamEntrySlots<'openaiChatCompletions'>() },
        into: { upstream: { response: { needs: upstreamExitSlots<'openaiChatCompletions'>() } } },
        execute: async (facts, scope) => await scope.into.upstream(facts),
      });
      const entry = asEntry(space.compose('test-entry:openaiChatCompletions', {
        entry: upstreamEntrySlots<'openaiChatCompletions'>(),
        exit: upstreamExitSlots<'openaiChatCompletions'>(),
        stages: [],
        ending: dispatch,
        targets: { upstream: pipeline },
      }));
      const { host, settle } = createTestHostScope();
      const call = host.run(entry, {
        'http.headers': [],
        upstream: toUpstreamSnapshot(localRecord),
        model: stubUpstreamModel({ id: 'llama3', upstreamModelId: 'llama3' }),
        payload: { model: 'llama3', messages: [{ role: 'user', content: 'hi' }] },
      }, {
        services: stubUpstreamServices({ fetcher: async () => directFetcher }),
      });
      const result = await call;
      if (result.outcome.kind === 'stream') {
        await collectManagedStream(host, result.outcome.stream);
      }
      host.abort(call).discard();
      host.close();
      await settle();
    },
  );
  assertEquals(auth, null);
});

test('ollamaRequestHeaders wraps apiKey in Secret<string> when present', () => {
  const { config } = assertOllamaUpstreamRecord(baseRecord);
  const headers = ollamaRequestHeaders(config, 'application/json');
  const authEntry = headers.find(([name]) => name === 'Authorization');
  assertExists(authEntry);
  assertEquals(typeof authEntry[1], 'object');
  assertEquals(String(authEntry[1]), '[secret]');
  assertThrows(() => getHeader(headers, 'Authorization'), TypeError);
});
