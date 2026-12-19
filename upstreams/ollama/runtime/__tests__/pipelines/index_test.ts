import { describe, expect, test } from 'vitest';

import { ollamaPipelines } from '../../src/pipelines/index.ts';
import { isReplayableBody, readReplayableBody } from '@floway-dev/http';
import { getHeader, isSecret, unwrapSecret } from '@floway-dev/pipeline';
import { jsonResponse, runPipeline } from '@floway-dev/test-utils';
import type { HttpCaptureRequest } from '@floway-dev/upstream';
import {
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/upstream/testing';

const captureRecorder = (captured: HttpCaptureRequest[]) => (request: HttpCaptureRequest) => {
  captured.push(request);
  return {
    recordResponse: () => {},
    recordChunk: () => {},
    finish: () => {},
    cancel: () => {},
    fail: () => {},
  };
};

describe('ollamaPipelines', () => {
  test('projects closed request fields, seals Authorization, and attaches or omits anthropic-beta', async () => {
    expect(ollamaPipelines.openaiEmbeddings.name).toBe('ollama:openai-embeddings');
    expect(ollamaPipelines.anthropicMessagesCountTokens.name).toBe('ollama:anthropic-messages-count-tokens');

    const captured: HttpCaptureRequest[] = [];
    let observedEmbeddingBody: unknown;
    const services = stubUpstreamServices({
      http: {
        capture: captureRecorder(captured),
        fetcher: () => async (url, init) => {
          if (url.endsWith('/v1/embeddings')) {
            const wireBody = isReplayableBody(init.body) ? await readReplayableBody(init.body) : (init.body ?? null);
            observedEmbeddingBody = JSON.parse(await new Response(wireBody).text());
            return jsonResponse({ object: 'list', data: [] });
          }
          return jsonResponse({ input_tokens: 12 });
        },
      },
    });

    await runPipeline(
      ollamaPipelines.openaiEmbeddings,
      {
        upstream: stubUpstreamSnapshot({
          kind: 'ollama',
          config: { baseUrl: 'http://localhost:11434', apiKey: 'ol-key' },
        }),
        model: stubUpstreamModel({ upstreamModelId: 'nomic-embed-text' }),
        payload: { input: 'hello' },
      },
      services,
    );

    await runPipeline(
      ollamaPipelines.anthropicMessagesCountTokens,
      {
        upstream: stubUpstreamSnapshot({
          kind: 'ollama',
          config: { baseUrl: 'http://localhost:11434' },
        }),
        model: stubUpstreamModel({ upstreamModelId: 'llama3.3' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m'],
      },
      services,
    );

    await runPipeline(
      ollamaPipelines.anthropicMessagesCountTokens,
      {
        upstream: stubUpstreamSnapshot({
          kind: 'ollama',
          config: { baseUrl: 'http://localhost:11434' },
        }),
        model: stubUpstreamModel({ upstreamModelId: 'llama3.3' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      services,
    );

    expect(captured).toHaveLength(3);
    expect(captured[0]!.url).toBe('http://localhost:11434/v1/embeddings');
    const auth = captured[0]!.headers.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
    expect(isSecret(auth)).toBe(true);
    expect(unwrapSecret(auth!)).toBe('Bearer ol-key');
    expect(getHeader(captured[0]!.headers, 'content-type')).toBe('application/json');
    expect(observedEmbeddingBody).toEqual({ input: 'hello', model: 'nomic-embed-text' });
    expect(getHeader(captured[1]!.headers, 'anthropic-beta')).toBe('context-1m');
    expect(getHeader(captured[2]!.headers, 'anthropic-beta')).toBeUndefined();
  });

  test('rejects non-ollama snapshots pre-network', async () => {
    let fetched = false;
    await expect(runPipeline(
      ollamaPipelines.anthropicMessages,
      {
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: {} }),
        model: stubUpstreamModel(),
        payload: { max_tokens: 16, messages: [] },
        anthropicBeta: [],
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            fetched = true;
            return jsonResponse({});
          },
        },
      }),
    )).rejects.toThrow('Expected ollama upstream record, got custom');
    expect(fetched).toBe(false);
  });
});
