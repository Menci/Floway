import { describe, expect, test } from 'vitest';

import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaFetchShow, ollamaFetchTags } from '../src/fetch.ts';
import { ollamaPipelines } from '../src/pipelines/index.ts';
import { directFetcher } from '@floway-dev/http';
import { isSecret } from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import {
  runPipeline,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type HttpCaptureRequest, type UpstreamRecord } from '@floway-dev/upstream';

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
    apiKey: '  ollama_test  ',
  },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

const noopCapture = (captured: HttpCaptureRequest[]) => (request: HttpCaptureRequest) => {
  captured.push(request);
  return {
    recordResponse: () => {},
    recordChunk: () => {},
    finish: () => {},
    cancel: () => {},
    fail: () => {},
  };
};

describe('Ollama auth headers', () => {
  test.each([
    { label: 'absent', config: { baseUrl: 'http://127.0.0.1:11434' } },
    { label: 'whitespace-only', config: { baseUrl: 'http://127.0.0.1:11434', apiKey: '   \t ' } },
  ])('Authorization header is omitted entirely when apiKey is $label (local daemon)', async ({ config: rawConfig }) => {
    const localRecord: UpstreamRecord = { ...baseRecord, config: rawConfig };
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
    await runPipeline(
      ollamaPipelines.openaiChatCompletions,
      {
        upstream: toUpstreamSnapshot({ ...localRecord, version: 1 }),
        model: stubUpstreamModel({ upstreamModelId: 'llama3' }),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async (_url, init) => {
            const headers = new Headers(init.headers);
            chatAuth = headers.get('Authorization');
            return sseResponse('data: [DONE]\n\n');
          },
        },
      }),
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const _item of host.open(res.response.value.value)) { /* drain */ }
          }
        },
      },
    );
    expect(chatAuth).toBeNull();
  });

  test('trims configured apiKey, wraps Authorization in Secret, and places auth and Content-Type after anthropic-beta', async () => {
    const captured: HttpCaptureRequest[] = [];
    await runPipeline(
      ollamaPipelines.anthropicMessages,
      {
        upstream: toUpstreamSnapshot({ ...baseRecord, version: 1 }),
        model: stubUpstreamModel({ upstreamModelId: 'gpt-oss:120b' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m', 'interleaved-thinking'],
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n'),
          capture: noopCapture(captured),
        },
      }),
      {
        onResponse: async (res, host) => {
          if (res.response.ok) {
            for await (const _item of host.open(res.response.value.value)) { /* drain */ }
          }
        },
      },
    );

    expect(captured).toHaveLength(1);
    const headers = captured[0]!.headers;
    expect(headers.map(([name]) => name)).toEqual(['anthropic-beta', 'Authorization', 'Content-Type']);
    expect(headers[0]![1]).toBe('context-1m,interleaved-thinking');
    expect(isSecret(headers[1]![1])).toBe(true);
    expect(unwrapSecret(headers[1]![1])).toBe('Bearer ollama_test');
    expect(headers[2]![1]).toBe('application/json');
  });

  test('ollamaFetchShow applies Authorization and Content-Type authoritatively', async () => {
    const { config } = assertOllamaUpstreamRecord(baseRecord);
    let observedAuth: string | null = null;
    let observedContentType: string | null = null;
    await withMockedFetch(
      request => {
        observedAuth = request.headers.get('Authorization');
        observedContentType = request.headers.get('Content-Type');
        return new Response('{}', { status: 200 });
      },
      async () => {
        await ollamaFetchShow(
          config,
          {
            method: 'POST',
            headers: new Headers({ Authorization: 'Bearer spoofed', 'Content-Type': 'text/plain' }),
            body: JSON.stringify({ name: 'llama3' }),
          },
          directFetcher,
        );
      },
    );
    expect(observedAuth).toBe('Bearer ollama_test');
    expect(observedContentType).toBe('application/json');
  });
});
