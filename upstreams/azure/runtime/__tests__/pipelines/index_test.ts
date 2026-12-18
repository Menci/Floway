import { describe, expect, test } from 'vitest';

import { azurePipelines } from '../../src/pipelines/index.ts';
import { isReplayableBody, readReplayableBody } from '@floway-dev/http';
import { getHeader, isSecret, unwrapSecret } from '@floway-dev/pipeline';
import { jsonResponse, runPipeline } from '@floway-dev/test-utils';
import type { HttpCaptureRequest } from '@floway-dev/upstream';
import {
  createTestEgressWebSocketService,
  stubUpstreamModel,
  stubUpstreamResponsesSession,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/upstream/testing';

const azureSnapshot = (endpoint = 'https://example.openai.azure.com') =>
  stubUpstreamSnapshot({
    kind: 'azure',
    config: { endpoint, apiKey: 'az-key' },
  });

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

describe('azurePipelines', () => {
  test('projects closed request fields and sealed api-key header for standard ops', async () => {
    expect(azurePipelines.openaiEmbeddings.name).toBe('azure:openai-embeddings');
    const captured: HttpCaptureRequest[] = [];
    let observedBody: unknown;

    await runPipeline(
      azurePipelines.openaiEmbeddings,
      {
        upstream: azureSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'emb-deploy' }),
        payload: { input: 'hello' },
      },
      stubUpstreamServices({
        http: {
          capture: captureRecorder(captured),
          fetcher: () => async (_url, init) => {
            const wireBody = isReplayableBody(init.body) ? await readReplayableBody(init.body) : (init.body ?? null);
            observedBody = JSON.parse(await new Response(wireBody).text());
            return jsonResponse({ object: 'list', data: [] });
          },
        },
      }),
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe('https://example.openai.azure.com/openai/v1/embeddings');
    expect(captured[0]!.method).toBe('POST');
    const apiKey = captured[0]!.headers.find(([name]) => name.toLowerCase() === 'api-key')?.[1];
    expect(isSecret(apiKey)).toBe(true);
    expect(unwrapSecret(apiKey!)).toBe('az-key');
    expect(getHeader(captured[0]!.headers, 'content-type')).toBe('application/json');
    expect(observedBody).toEqual({ input: 'hello', model: 'emb-deploy' });
  });

  test('attaches anthropic-beta when non-empty and omits it when empty on Anthropic ops', async () => {
    expect(azurePipelines.anthropicMessagesCountTokens.name).toBe('azure:anthropic-messages-count-tokens');
    const captured: HttpCaptureRequest[] = [];
    const services = stubUpstreamServices({
      http: {
        capture: captureRecorder(captured),
        fetcher: () => async () => jsonResponse({ input_tokens: 7 }),
      },
    });

    await runPipeline(
      azurePipelines.anthropicMessagesCountTokens,
      {
        upstream: azureSnapshot('https://example.services.ai.azure.com/anthropic'),
        model: stubUpstreamModel({ upstreamModelId: 'claude-prod' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m', 'advanced-tool-use'],
      },
      services,
    );

    await runPipeline(
      azurePipelines.anthropicMessagesCountTokens,
      {
        upstream: azureSnapshot('https://example.services.ai.azure.com/anthropic'),
        model: stubUpstreamModel({ upstreamModelId: 'claude-prod' }),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      services,
    );

    expect(captured).toHaveLength(2);
    expect(getHeader(captured[0]!.headers, 'anthropic-beta')).toBe('context-1m,advanced-tool-use');
    expect(getHeader(captured[0]!.headers, 'anthropic-version')).toBe('2023-06-01');
    const xApiKey = captured[0]!.headers.find(([name]) => name.toLowerCase() === 'x-api-key')?.[1];
    expect(isSecret(xApiKey)).toBe(true);
    expect(unwrapSecret(xApiKey!)).toBe('az-key');
    expect(getHeader(captured[1]!.headers, 'anthropic-beta')).toBeUndefined();
  });

  test('rejects non-azure upstream snapshots pre-network', async () => {
    let fetched = false;
    await expect(runPipeline(
      azurePipelines.openaiEmbeddings,
      {
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: {} }),
        model: stubUpstreamModel(),
        payload: { input: 'hello' },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            fetched = true;
            return jsonResponse({});
          },
        },
      }),
    )).rejects.toThrow('Expected azure upstream record, got custom');
    expect(fetched).toBe(false);
  });

  test('openaiResponses uses wss://<resource>/openai/v1/responses on WS ingress with L1 continuation and keeps compact on HTTP', async () => {
    let seq = 0;
    const ws = createTestEgressWebSocketService({
      onSend: (_body, socket) => {
        seq++;
        socket.pushText(JSON.stringify({
          type: 'response.completed',
          sequence_number: 0,
          response: {
            id: `resp_az_${seq}`,
            object: 'response',
            model: 'gpt-5',
            status: 'completed',
            output: [{
              type: 'message',
              id: `msg_${seq}`,
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: `Az ${seq}`, annotations: [] }],
            }],
            error: null,
            incomplete_details: null,
          },
        }));
      },
    });
    const httpCalls: string[] = [];
    const services = stubUpstreamServices({
      egressWebSocket: ws.service,
      responsesSession: stubUpstreamResponsesSession('az-ws-secret'),
      http: {
        fetcher: () => async url => {
          httpCalls.push(url);
          return jsonResponse({ id: 'cmp_1', object: 'response.compaction', created_at: 1, output: [] });
        },
      },
    });
    const upstream = azureSnapshot('https://myres.openai.azure.com');
    const model = stubUpstreamModel({ upstreamModelId: 'gpt-5-deploy' });

    const runTurn = async (
      input: { readonly type: 'message'; readonly role: 'user' | 'assistant'; readonly content: string }[],
      action: 'generate' | 'compact' = 'generate',
    ) => {
      await runPipeline(
        azurePipelines.openaiResponses,
        { upstream, model, action, payload: { input, stream: true } },
        services,
        {
          onResponse: async (res, host) => {
            if (res.response.ok) {
              for await (const _item of host.open(res.response.value.body)) { /* drain */ }
            }
          },
        },
      );
    };

    // Turn 1: dials wss:// with sealed api-key, omits content-type & stream, sends type: "response.create".
    await runTurn([{ type: 'message', role: 'user', content: 'hello' }]);
    expect(ws.dials).toHaveLength(1);
    expect(ws.dials[0]!.url).toBe('wss://myres.openai.azure.com/openai/v1/responses');
    expect(ws.dials[0]!.headers.find(([k]) => k.toLowerCase() === 'api-key')?.[1]).toBe('az-key');
    expect(ws.dials[0]!.headers.find(([k]) => k.toLowerCase() === 'content-type')).toBeUndefined();
    expect(ws.sentBodies[0]).toMatchObject({ type: 'response.create', model: 'gpt-5-deploy' });
    expect('stream' in ws.sentBodies[0]!).toBe(false);

    // Turn 2: reuses the open WS socket and sends delta via L1 previous_response_id.
    await runTurn([
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'message', role: 'assistant', content: 'Az 1' },
      { type: 'message', role: 'user', content: 'follow-up' },
    ]);
    expect(ws.dials).toHaveLength(1);
    expect(ws.sentBodies[1]!.previous_response_id).toBe('resp_az_1');
    expect(ws.sentBodies[1]!.input).toEqual([{ type: 'message', role: 'user', content: 'follow-up' }]);

    // Compact action stays on HTTP even when egressWebSocket is present.
    await runTurn([{ type: 'message', role: 'user', content: 'compact me' }], 'compact');
    expect(httpCalls).toEqual(['https://myres.openai.azure.com/openai/v1/responses/compact']);
  });
});
