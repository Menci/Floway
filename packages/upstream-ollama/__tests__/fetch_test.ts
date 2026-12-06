import { describe, expect, test } from 'vitest';

import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaFetchTags } from '../src/fetch.ts';
import { ollamaUpstreamPlugin } from '../src/index.ts';
import { ollamaHeaders } from '../src/pipelines/index.ts';
import { compile, createHostScope, isSecret } from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import { sseResponse, stubUpstreamModel, stubUpstreamServices, withMockedFetch } from '@floway-dev/test-utils';
import { directFetcher, identityWrapUpstreamCall, toUpstreamSnapshot, type UpstreamRecord } from '@floway-dev/upstream';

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
        await ollamaFetchTags(config, { method: 'GET' }, { fetcher: directFetcher, wrapUpstreamCall: identityWrapUpstreamCall });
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
        'http.headers': [['x-client-leak', 'drop']],
        upstream: toUpstreamSnapshot(localRecord),
        model: stubUpstreamModel({ upstreamModelId: 'llama3' }),
        payload: { model: 'llama3', messages: [{ role: 'user', content: 'hi' }] },
      },
      {
        services: stubUpstreamServices({
          fetcher: () => async (_url, init) => {
            chatAuth = new Headers(init.headers).get('Authorization');
            return sseResponse('data: [DONE]\n\n');
          },
        }),
      },
    );
    try {
      const answer = await call;
      if (answer.outcome.kind === 'stream') {
        for await (const _item of host.openStream(answer.outcome.stream)) { /* drain */ }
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
