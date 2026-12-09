import { describe, expect, test } from 'vitest';

import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaFetchTags } from '../src/fetch.ts';
import { ollamaUpstreamPlugin } from '../src/index.ts';
import { ollamaHeaders } from '../src/pipelines/index.ts';
import { directFetcher } from '@floway-dev/http';
import { compile, createHostScope, isSecret } from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import { sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamRecord } from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices } from '@floway-dev/upstream/testing';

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

describe('Ollama auth headers', () => {
  test('Authorization header is omitted entirely when apiKey is absent (local daemon)', async () => {
    const localRecord: UpstreamRecord = {
      ...baseRecord,
      config: { baseUrl: 'http://127.0.0.1:11434' },
    };
    const { config } = assertOllamaUpstreamRecord(localRecord);

    let tagsAuth: string | null = 'present';
    await withMockedFetch(
      request => {
        tagsAuth = request.headers.get('Authorization');
        return new Response('{"models":[]}', { status: 200 });
      },
      async () => {
        await ollamaFetchTags(config, { method: 'GET' }, directFetcher);
      },
    );
    expect(tagsAuth).toBeNull();

    let chatAuth: string | null = 'present';
    const compiled = compile(ollamaUpstreamPlugin.pipelines.openaiChatCompletions!);
    const bgTasks: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: promise => {
        bgTasks.push(promise);
      },
    });
    const call = host.run(
      compiled,
      {
        'inbound.headers': [['x-client-leak', 'drop']],
        upstream: toUpstreamSnapshot(localRecord),
        model: stubUpstreamModel({ upstreamModelId: 'llama3' }),
        payload: { model: 'llama3', messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        inferenceFetcher: () => async (_url, init) => {
          chatAuth = new Headers(init.headers).get('Authorization');
          return sseResponse('data: [DONE]\n\n');
        },
      }),
    );
    try {
      const res = await call;
      if (res.response.ok) {
        for await (const _item of host.open(res.response.value)) { /* drain */ }
      }
    } finally {
      host.cancel(call);
      host.close();
    }
    expect(chatAuth).toBeNull();
  });

  test('wraps configured bearer apiKey in Secret', () => {
    const { config } = assertOllamaUpstreamRecord(baseRecord);
    const headers = ollamaHeaders(config);
    const auth = headers.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
    expect(isSecret(auth)).toBe(true);
    expect(unwrapSecret(auth!)).toBe('Bearer ollama_test');
  });
});
