import { describe, expect, test } from 'vitest';

import { parseJsonObjectFromBufferedBody } from '../../../src/http/body.ts';
import {
  UpstreamContractError,
  type HttpCaptureRecorder,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../../../src/http/types.ts';
import { sseHttpBody } from '../../../src/pipeline/http.ts';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamOp,
  type UpstreamOpMap,
  type UpstreamStreamError,
} from '../../../src/pipeline/ops.ts';
import {
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamBaseSpace,
  upstreamOpSpaces,
  type UpstreamBaseRequest,
  type UpstreamPipelineMap,
  type UpstreamResponse,
  type UpstreamServices,
} from '../../../src/pipeline/space.ts';
import {
  createDecodeProtocolResponseStage,
  type DecodeProtocolResponseStageOptions,
} from '../../../src/pipeline/stages/decode-protocol-response.ts';
import { createReadHttpResponseStage } from '../../../src/pipeline/stages/read-http-response.ts';
import { createSendHttpStage } from '../../../src/pipeline/stages/send-http.ts';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import { HTTP_TRANSPORT_FAILURE, HttpTransportError } from '@floway-dev/http';
import {
  carryResources,
  createStream,
  defineSpace,
  getHeader,
  getHeaders,
  isStream,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { SseReadableFrame } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();

class NonFailoverConfigError extends Error {
  override readonly name = 'NonFailoverConfigError';
  readonly [HTTP_TRANSPORT_FAILURE] = false;
}

const createPrepareStage = (op: UpstreamOp) =>
  upstreamBaseSpace.stage.step({
    name: `test:${UPSTREAM_OP_SLUG[op]}:prepare`,
    request: {
      needs: { upstream: required, model: required },
      provides: {
        'outbound.http.url': required,
        'outbound.http.method': required,
        'outbound.http.headers': required,
        'outbound.http.body': required,
      },
    },
    execute: async (req, scope) => await scope.next({
      ...req,
      'outbound.http.url': `https://api.example.test/${UPSTREAM_OP_SLUG[op]}`,
      'outbound.http.method': 'POST',
      'outbound.http.headers': [['content-type', 'application/json']],
      'outbound.http.body': { kind: 'none' },
    }),
  });

const buildClosedPipeline = <
  Op extends Exclude<UpstreamOp, 'anthropicMessages' | 'anthropicMessagesCountTokens'>,
>(
  op: Op,
  options?: DecodeProtocolResponseStageOptions<Op>,
) =>
  defineSpace<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >().compose(`test:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createPrepareStage(op),
      createDecodeProtocolResponseStage(op, options),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

describe('createDecodeProtocolResponseStage', () => {
  test('composes closed-header and open-header pipelines contravariantly into UpstreamPipelineMap and keeps outbound.http.head unconsumed', async () => {
    const pipelines = {
      openaiChatCompletions: upstreamOpSpaces.openaiChatCompletions.compose('test:open-chat', {
        request: UPSTREAM_OPEN_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('openaiChatCompletions'),
          createDecodeProtocolResponseStage('openaiChatCompletions'),
          createReadHttpResponseStage(),
          createSendHttpStage(),
        ],
      }),
      openaiResponses: upstreamOpSpaces.openaiResponses.compose('test:closed-responses', {
        request: UPSTREAM_CLOSED_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('openaiResponses'),
          createDecodeProtocolResponseStage('openaiResponses'),
          createReadHttpResponseStage(),
          createSendHttpStage(),
        ],
      }),
      openaiResponsesCompact: upstreamOpSpaces.openaiResponsesCompact.compose('test:closed-compact', {
        request: UPSTREAM_CLOSED_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('openaiResponsesCompact'),
          createDecodeProtocolResponseStage('openaiResponsesCompact'),
          createReadHttpResponseStage(),
          createSendHttpStage(),
        ],
      }),
      anthropicMessages: upstreamOpSpaces.anthropicMessages.compose('test:closed-anthropic', {
        request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('anthropicMessages'),
          createDecodeProtocolResponseStage('anthropicMessages'),
          createReadHttpResponseStage(),
          createSendHttpStage(),
        ],
      }),
      anthropicMessagesCountTokens: upstreamOpSpaces.anthropicMessagesCountTokens.compose('test:open-anthropic-count', {
        request: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('anthropicMessagesCountTokens'),
          createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
          createReadHttpResponseStage(),
          createSendHttpStage(),
        ],
      }),
    } satisfies UpstreamPipelineMap;

    expect(Object.keys(pipelines)).toHaveLength(5);

    // Outer observer stage inspects outbound.http.head while forwarding stream response intact.
    const observedOuterHeads: HttpResponseHead[] = [];
    const observedPipeline = upstreamOpSpaces.openaiChatCompletions.compose('test:observe-head', {
      request: UPSTREAM_CLOSED_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        upstreamOpSpaces.openaiChatCompletions.stage.step({
          name: 'test:observe-head-step',
          response: {
            needs: { 'outbound.http.head': required, response: required },
          },
          execute: async (req, scope) => {
            const res = await scope.next(req);
            if (res['outbound.http.head'].ok) {
              observedOuterHeads.push(res['outbound.http.head'].value);
            }
            return res;
          },
        }),
        createPrepareStage('openaiChatCompletions'),
        createDecodeProtocolResponseStage('openaiChatCompletions'),
        createReadHttpResponseStage(),
        createSendHttpStage(),
      ],
    });

    const contents: string[] = [];
    const run = await runPipeline(
      observedPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream', 'x-upstream-req': 'req-77' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          expect('outbound.http.body' in res).toBe(false);
          expect('outbound.http.raw' in res).toBe(false);
          expect(res['outbound.http.head'].ok).toBe(true);
          if (res['outbound.http.head'].ok) {
            expect(res['outbound.http.head'].value.status).toBe(200);
            expect(getHeader(res['outbound.http.head'].value.headers, 'x-upstream-req')).toBe('req-77');
          }
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok && 'choices' in item.value) {
              contents.push(item.value.choices[0]?.delta.content ?? '');
            }
          }
        },
      },
    );

    expect(observedOuterHeads).toHaveLength(1);
    expect(observedOuterHeads[0]?.status).toBe(200);
    expect(getHeader(observedOuterHeads[0]?.headers ?? [], 'x-upstream-req')).toBe('req-77');
    expect(contents).toEqual(['hello']);
    expect(run.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('decodes streaming ops (chat completions, responses, anthropic, gemini) and supports custom stream override', async () => {
    // 1. OpenAI Chat Completions: completes immediately on [DONE] while HTTP body stays open.
    let chatCancelled = false;
    const chatEvents: unknown[] = [];
    const chatRun = await runPipeline(
      buildClosedPipeline('openaiChatCompletions'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let sent = false;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  if (!sent) {
                    sent = true;
                    ctrl.enqueue(textEncoder.encode(
                      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n'
                      + 'data: [DONE]\n\n',
                    ));
                  }
                },
                cancel() {
                  chatCancelled = true;
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
            );
          },
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok) chatEvents.push(item.value);
          }
        },
      },
    );
    expect(chatEvents).toHaveLength(1);
    expect(chatCancelled).toBe(true);
    expect(chatRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    // 2. OpenAI Responses
    const responsesEventTypes: string[] = [];
    await runPipeline(
      buildClosedPipeline('openaiResponses'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            'event: response.created\n'
            + 'data: {"type":"response.created","sequence_number":0,"response":{"id":"resp-1","object":"response","created_at":1,"status":"in_progress","model":"gpt-5","output":[]}}\n\n'
            + 'event: response.completed\n'
            + 'data: {"type":"response.completed","sequence_number":1,"response":{"id":"resp-1","object":"response","created_at":1,"status":"completed","model":"gpt-5","output":[]}}\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok) responsesEventTypes.push(item.value.type);
          }
        },
      },
    );
    expect(responsesEventTypes).toEqual(['response.created', 'response.in_progress', 'response.completed']);

    // 3. Anthropic Messages: completes immediately on message_stop while HTTP body stays open.
    let anthropicCancelled = false;
    const anthropicPipeline = upstreamOpSpaces.anthropicMessages.compose('test:anthropic-messages', {
      request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        createPrepareStage('anthropicMessages'),
        createDecodeProtocolResponseStage('anthropicMessages'),
        createReadHttpResponseStage(),
        createSendHttpStage(),
      ],
    });
    const anthropicEvents: string[] = [];
    const anthropicRun = await runPipeline(
      anthropicPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let sent = false;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  if (!sent) {
                    sent = true;
                    ctrl.enqueue(textEncoder.encode(
                      'event: ping\ndata: {"type":"ping"}\n\n'
                      + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
                    ));
                  }
                },
                cancel() {
                  anthropicCancelled = true;
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          },
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok) anthropicEvents.push(item.value.type);
          }
        },
      },
    );
    expect(anthropicEvents).toEqual(['ping', 'message_stop']);
    expect(anthropicCancelled).toBe(true);
    expect(anthropicRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    // 4. Gemini GenerateContent
    const geminiTexts: string[] = [];
    await runPipeline(
      buildClosedPipeline('geminiGenerateContent'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hello "}]}}]}\n\n'
            + 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"gemini"}]},"finishReason":"STOP"}]}\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok && 'candidates' in item.value) {
              const part = item.value.candidates?.[0]?.content?.parts?.[0];
              if (part && 'text' in part && typeof part.text === 'string') {
                geminiTexts.push(part.text);
              }
            }
          }
        },
      },
    );
    expect(geminiTexts).toEqual(['hello ', 'gemini']);

    // 5. Custom stream decoder override
    const customStreamEvents: string[] = [];
    await runPipeline(
      buildClosedPipeline('geminiGenerateContent', {
        async *stream(frames) {
          for await (const frame of frames) {
            if (!frame.ok) return;
            yield ok({
              candidates: [{ content: { role: 'model', parts: [{ text: `custom:${frame.value.data}` }] }, finishReason: 'STOP' }],
            });
          }
        },
      }),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('data: payload\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        },
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok && 'candidates' in item.value) {
              const part = item.value.candidates?.[0]?.content?.parts?.[0];
              if (part && 'text' in part && typeof part.text === 'string') {
                customStreamEvents.push(part.text);
              }
            }
          }
        },
      },
    );
    expect(customStreamEvents).toEqual(['custom:payload']);
  });

  test('decodes scalar ops (JSON object, custom scalar override, and passthrough BufferedHttpBody) and rejects malformed JSON scalars', async () => {
    // 1. openaiResponsesCompact default + custom scalar override
    const compactionBody = {
      id: 'cmp-1',
      object: 'response.compaction' as const,
      created_at: 1,
      output: [{ type: 'compaction' as const, id: 'c-1', encrypted_content: 'enc-blob' }],
    };
    const compactRun = await runPipeline(
      buildClosedPipeline('openaiResponsesCompact'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(compactionBody), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(compactRun.response.response).toEqual({ ok: true, value: compactionBody });

    const reshapedRun = await runPipeline(
      buildClosedPipeline('openaiResponsesCompact', {
        scalar: (body, { head }) => {
          const parsed = parseJsonObjectFromBufferedBody<{ readonly id: string }>(body, head);
          return {
            id: `reshaped-${parsed.id}`,
            object: 'response.compaction',
            created_at: 42,
            output: [],
          };
        },
      }),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ id: 'raw-9' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(reshapedRun.response.response.ok).toBe(true);
    if (reshapedRun.response.response.ok) {
      expect(reshapedRun.response.response.value.id).toBe('reshaped-raw-9');
    }

    // 2. Count tokens & embeddings scalar JSON objects
    const embeddingsRun = await runPipeline(
      buildClosedPipeline('openaiEmbeddings'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: 'hello' },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ object: 'list', data: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(embeddingsRun.response.response).toEqual({ ok: true, value: { object: 'list', data: [] } });

    const geminiCountRun = await runPipeline(
      buildClosedPipeline('geminiGenerateContentCountTokens'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ totalTokens: 12 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(geminiCountRun.response.response).toEqual({ ok: true, value: { totalTokens: 12 } });

    // 3. Passthrough BufferedHttpBody scalar ops: rerank, decision, alphaSearch
    const rerankRun = await runPipeline(
      buildClosedPipeline('rerank'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(rerankRun.response.response).toEqual({
      ok: true,
      value: { kind: 'json', value: { results: [{ index: 0, relevance_score: 0.9 }] } },
    });

    const decisionRun = await runPipeline(
      buildClosedPipeline('decision'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: {
          sourceProtocol: 'openai-decisions',
          raw: {},
          state: { kind: 'text', value: 'hello' },
          questions: [],
        },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('plain-decision', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        },
      }),
    );
    expect(decisionRun.response.response).toEqual({
      ok: true,
      value: { kind: 'text', text: 'plain-decision' },
    });

    const alphaRun = await runPipeline(
      buildClosedPipeline('alphaSearch'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { query: 'test' },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(null, { status: 204 }),
        },
      }),
    );
    expect(alphaRun.response.response).toEqual({ ok: true, value: { kind: 'none' } });

    // 4. Malformed / empty / non-object JSON on JSON-object scalar op throws UpstreamContractError.
    const embeddingsPipeline = buildClosedPipeline('openaiEmbeddings');
    for (const body of ['', '   ', '{broken', '"just-a-string"', '[1, 2, 3]']) {
      await expect(runPipeline(
        embeddingsPipeline,
        {
          upstream: stubUpstreamSnapshot(),
          model: stubUpstreamModel(),
          payload: { input: 'hello' },
        },
        stubUpstreamServices({
          http: {
            fetcher: () => async () => new Response(body, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          },
        }),
      )).rejects.toBeInstanceOf(UpstreamContractError);
    }
  });

  test('dispatches hybrid ops (completions, images, audio) from actual response media type regardless of payload stream flag', async () => {
    // 1. openaiCompletions (scalar, stream, and JSON response to stream: true payload)
    const completionsPipeline = buildClosedPipeline('openaiCompletions');
    const cmplScalar = await runPipeline(
      completionsPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { prompt: 'hi' },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            JSON.stringify({ id: 'cmpl-1', object: 'text_completion', created: 1, model: 'm', choices: [{ index: 0, text: 'ok', finish_reason: 'stop' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        },
      }),
    );
    expect(cmplScalar.response.response.ok && !isStream(cmplScalar.response.response.value)).toBe(true);

    const cmplTexts: string[] = [];
    await runPipeline(
      completionsPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { prompt: 'hi', stream: true },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            'data: {"id":"cmpl-2","object":"text_completion","created":1,"model":"m","choices":[{"index":0,"text":"streamed","finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok || !isStream(res.response.value)) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok && 'choices' in item.value) cmplTexts.push(item.value.choices[0]?.text ?? '');
          }
        },
      },
    );
    expect(cmplTexts).toEqual(['streamed']);

    const jsonForStreamingPayload = await runPipeline(
      completionsPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { prompt: 'hi', stream: true },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            JSON.stringify({ id: 'cmpl-json', object: 'text_completion', created: 1, model: 'm', choices: [{ index: 0, text: 'scalar-fallback', finish_reason: 'stop' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        },
      }),
    );
    expect(jsonForStreamingPayload.response.response.ok && !isStream(jsonForStreamingPayload.response.response.value)).toBe(true);

    // 2. openaiImagesGenerations
    const imgGenPipeline = buildClosedPipeline('openaiImagesGenerations');
    const imgGenScalar = await runPipeline(
      imgGenPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { prompt: 'a cat' },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            JSON.stringify({ created: 1, data: [{ b64_json: 'AA==' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        },
      }),
    );
    expect(imgGenScalar.response.response.ok && !isStream(imgGenScalar.response.response.value)).toBe(true);

    const imgGenEvents: string[] = [];
    await runPipeline(
      imgGenPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { prompt: 'a cat', stream: true },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            'event: image_generation.completed\ndata: {"type":"image_generation.completed","b64_json":"AA=="}\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok || !isStream(res.response.value)) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok && typeof item.value.event.type === 'string') imgGenEvents.push(item.value.event.type);
          }
        },
      },
    );
    expect(imgGenEvents).toEqual(['image_generation.completed']);

    // 3. openaiImagesEdits (scalar + stream with boolean true and string 'true')
    const imgEditPipeline = buildClosedPipeline('openaiImagesEdits');
    const imgEditScalar = await runPipeline(
      imgEditPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { images: [], parameters: { prompt: 'edit' } },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            JSON.stringify({ created: 1, data: [{ b64_json: 'BB==' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        },
      }),
    );
    expect(imgEditScalar.response.response.ok && !isStream(imgEditScalar.response.response.value)).toBe(true);

    for (const streamFlag of [true, 'true'] as const) {
      const editEvents: string[] = [];
      await runPipeline(
        imgEditPipeline,
        {
          upstream: stubUpstreamSnapshot(),
          model: stubUpstreamModel(),
          payload: { images: [], parameters: { prompt: 'edit', stream: streamFlag } },
        },
        stubUpstreamServices({
          http: {
            fetcher: () => async () => new Response(
              'event: image_edit.completed\ndata: {"type":"image_edit.completed","b64_json":"BB=="}\n\n',
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            ),
          },
        }),
        {
          onResponse: async (res, host) => {
            if (!res.response.ok || !isStream(res.response.value)) return;
            for await (const item of host.open(res.response.value)) {
              if (item.ok && typeof item.value.event.type === 'string') editEvents.push(item.value.event.type);
            }
          },
        },
      );
      expect(editEvents).toEqual(['image_edit.completed']);
    }

    // 4. openaiAudioTranscriptions (buffered text + SSE stream)
    const audioPipeline = buildClosedPipeline('openaiAudioTranscriptions');
    const audioScalar = await runPipeline(
      audioPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { entries: [{ name: 'response_format', value: 'text' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('transcribed hello', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
        },
      }),
    );
    expect(audioScalar.response.response).toEqual({
      ok: true,
      value: { kind: 'text', text: 'transcribed hello' },
    });

    const audioEvents: string[] = [];
    await runPipeline(
      audioPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { entries: [{ name: 'stream', value: 'true' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            'event: transcript.text.done\ndata: {"type":"transcript.text.done","text":"hi"}\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok || !isStream(res.response.value)) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok) audioEvents.push(item.value.event.type);
          }
        },
      },
    );
    expect(audioEvents).toEqual(['transcript.text.done']);
  });

  test('classifies protocol errors for OpenAI, OpenAI Responses, Anthropic, and Gemini (including [{ error }] unwrap and RPC status normalization)', async () => {
    // 1. OpenAIErrorBody + multi-line header preservation on outbound.http.head
    const openaiErrBody = { error: { message: 'rate limit reached', type: 'rate_limit_error', code: 'rate_limit_exceeded' } };
    const openaiErrRun = await runPipeline(
      buildClosedPipeline('openaiChatCompletions'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            const headers = new Headers();
            headers.set('content-type', 'application/json');
            headers.set('retry-after', '30');
            headers.append('set-cookie', 'k1=v1');
            headers.append('set-cookie', 'k2=v2');
            return new Response(JSON.stringify(openaiErrBody), { status: 429, headers });
          },
        },
      }),
    );
    expect(openaiErrRun.response['outbound.http.head'].ok).toBe(true);
    if (openaiErrRun.response['outbound.http.head'].ok) {
      expect(openaiErrRun.response['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(openaiErrRun.response['outbound.http.head'].value.headers, 'retry-after')).toBe('30');
      expect(getHeaders(openaiErrRun.response['outbound.http.head'].value.headers, 'set-cookie')).toEqual(['k1=v1', 'k2=v2']);
    }
    expect(openaiErrRun.response.response).toEqual({
      ok: false,
      error: { kind: 'protocol', error: openaiErrBody },
    });

    // 2. OpenAIResponsesErrorBody: both nested OpenAIErrorBody and flat OpenAIResponsesFlatErrorBody
    const responsesPipeline = buildClosedPipeline('openaiResponses');
    for (const body of [
      { error: { message: 'nested error', type: 'invalid_request_error' } },
      { type: 'error', message: 'flat responses error', code: 'server_error' },
    ]) {
      const run = await runPipeline(
        responsesPipeline,
        {
          upstream: stubUpstreamSnapshot(),
          model: stubUpstreamModel(),
          payload: { input: [] },
        },
        stubUpstreamServices({
          http: {
            fetcher: () => async () => new Response(JSON.stringify(body), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }),
          },
        }),
      );
      expect(run.response.response).toEqual({
        ok: false,
        error: { kind: 'protocol', error: body },
      });
    }

    // 3. AnthropicErrorBody
    const anthropicPipeline = upstreamOpSpaces.anthropicMessages.compose('test:anthropic-errors', {
      request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        createPrepareStage('anthropicMessages'),
        createDecodeProtocolResponseStage('anthropicMessages'),
        createReadHttpResponseStage(),
        createSendHttpStage(),
      ],
    });
    const anthropicErrBody = {
      type: 'error',
      error: { type: 'overloaded_error', message: 'Overloaded' },
      request_id: 'req_ant_1',
    };
    const anthropicErrRun = await runPipeline(
      anthropicPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(anthropicErrBody), {
            status: 529,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(anthropicErrRun.response.response).toEqual({
      ok: false,
      error: { kind: 'protocol', error: anthropicErrBody },
    });

    // 4. GeminiGenerateContentErrorResponse: direct object, [{ error }] array unwrap, and RPC status normalization
    const geminiPipeline = buildClosedPipeline('geminiGenerateContent');

    // Direct object with matching status (429)
    const directGeminiErr = { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } };
    const directGeminiRun = await runPipeline(
      geminiPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(directGeminiErr), {
            status: 429,
            headers: { 'content-type': 'application/json', 'x-google-trace': 'g-1' },
          }),
        },
      }),
    );
    expect(directGeminiRun.response['outbound.http.head'].ok).toBe(true);
    if (directGeminiRun.response['outbound.http.head'].ok) {
      expect(directGeminiRun.response['outbound.http.head'].value.status).toBe(429);
      expect(getHeader(directGeminiRun.response['outbound.http.head'].value.headers, 'x-google-trace')).toBe('g-1');
    }
    expect(directGeminiRun.response.response).toEqual({
      ok: false,
      error: { kind: 'protocol', error: directGeminiErr },
    });

    // Single-element array wrapped [{ error }] with HTTP status differing from valid 4xx/5xx RPC code -> normalizes head.status
    const arrayGeminiErr = { error: { code: 503, message: 'Service unavailable', status: 'UNAVAILABLE' } };
    const arrayGeminiRun = await runPipeline(
      geminiPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify([arrayGeminiErr]), {
            status: 400,
            headers: { 'content-type': 'application/json', 'x-google-trace': 'g-2' },
          }),
        },
      }),
    );
    expect(arrayGeminiRun.response['outbound.http.head'].ok).toBe(true);
    if (arrayGeminiRun.response['outbound.http.head'].ok) {
      expect(arrayGeminiRun.response['outbound.http.head'].value.status).toBe(503);
      expect(getHeader(arrayGeminiRun.response['outbound.http.head'].value.headers, 'x-google-trace')).toBe('g-2');
    }
    expect(arrayGeminiRun.response.response).toEqual({
      ok: false,
      error: { kind: 'protocol', error: arrayGeminiErr },
    });

    // Out-of-range gRPC error.code (e.g., 8 = RESOURCE_EXHAUSTED in gRPC numbering) normalizes head.status to 500
    const grpcCodeErr = { error: { code: 8, message: 'gRPC resource exhausted', status: 'RESOURCE_EXHAUSTED' } };
    const grpcCodeRun = await runPipeline(
      geminiPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify([grpcCodeErr]), {
            status: 400,
            headers: { 'content-type': 'application/json', 'x-google-trace': 'g-3' },
          }),
        },
      }),
    );
    expect(grpcCodeRun.response['outbound.http.head'].ok).toBe(true);
    if (grpcCodeRun.response['outbound.http.head'].ok) {
      expect(grpcCodeRun.response['outbound.http.head'].value.status).toBe(500);
      expect(getHeader(grpcCodeRun.response['outbound.http.head'].value.headers, 'x-google-trace')).toBe('g-3');
    }
    expect(grpcCodeRun.response.response).toEqual({
      ok: false,
      error: { kind: 'protocol', error: grpcCodeErr },
    });
  });

  test('falls back to raw OperationError for non-protocol JSON, HTML/text, empty error bodies, and raw-only ops (rerank, decision)', async () => {
    // Non-protocol JSON on OpenAI op -> raw json
    const nonProtoJsonRun = await runPipeline(
      buildClosedPipeline('openaiEmbeddings'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: 'hello' },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ message: 'gateway timeout' }), {
            status: 504,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(nonProtoJsonRun.response.response).toEqual({
      ok: false,
      error: { kind: 'raw', body: { kind: 'json', value: { message: 'gateway timeout' } } },
    });

    // HTML error page -> raw text
    const htmlErrRun = await runPipeline(
      buildClosedPipeline('openaiChatCompletions'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('<html><body>502 Bad Gateway</body></html>', {
            status: 502,
            headers: { 'content-type': 'text/html' },
          }),
        },
      }),
    );
    expect(htmlErrRun.response.response).toEqual({
      ok: false,
      error: { kind: 'raw', body: { kind: 'text', text: '<html><body>502 Bad Gateway</body></html>' } },
    });

    // Empty non-2xx body -> raw none
    const emptyErrRun = await runPipeline(
      buildClosedPipeline('openaiChatCompletions'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(null, { status: 503 }),
        },
      }),
    );
    expect(emptyErrRun.response.response).toEqual({
      ok: false,
      error: { kind: 'raw', body: { kind: 'none' } },
    });

    // Multi-element array on Gemini does not match single-element unwrap -> raw json
    const multiGeminiErr = [
      { error: { code: 400, message: 'a', status: 'INVALID_ARGUMENT' } },
      { error: { code: 400, message: 'b', status: 'INVALID_ARGUMENT' } },
    ];
    const multiGeminiRun = await runPipeline(
      buildClosedPipeline('geminiGenerateContent'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(multiGeminiErr), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(multiGeminiRun.response.response).toEqual({
      ok: false,
      error: { kind: 'raw', body: { kind: 'json', value: multiGeminiErr } },
    });

    // rerank and decision always classify errors as raw even when shaped like OpenAIErrorBody
    const openaiShaped = { error: { message: 'bad rerank input', type: 'invalid_request_error' } };
    const rerankErrRun = await runPipeline(
      buildClosedPipeline('rerank'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(openaiShaped), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(rerankErrRun.response.response).toEqual({
      ok: false,
      error: { kind: 'raw', body: { kind: 'json', value: openaiShaped } },
    });

    const decisionErrRun = await runPipeline(
      buildClosedPipeline('decision'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: {
          sourceProtocol: 'openai-decisions',
          raw: {},
          state: { kind: 'text', value: 'hello' },
          questions: [],
        },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(openaiShaped), {
            status: 422,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(decisionErrRun.response.response).toEqual({
      ok: false,
      error: { kind: 'raw', body: { kind: 'json', value: openaiShaped } },
    });
  });

  test('handles bodyless 200 SSE contract error, unexpected SSE on scalar op, and unexpected non-SSE on stream-only op', async () => {
    // 1. Bodyless 200 SSE on streaming/hybrid op -> transport OperationError wrapping UpstreamContractError + ok head
    let finishedCapture = false;
    const emptySseRun = await runPipeline(
      buildClosedPipeline('openaiAudioTranscriptions'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { entries: [{ name: 'stream', value: 'true' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(null, {
            status: 200,
            headers: { 'content-type': 'text/event-stream', 'x-empty-trace': 'empty-sse' },
          }),
          capture: (): HttpCaptureRecorder => ({
            recordResponse: () => {},
            recordChunk: () => {},
            finish: () => { finishedCapture = true; },
            cancel: () => {},
            fail: () => {},
          }),
        },
      }),
    );

    expect(finishedCapture).toBe(true);
    expect(emptySseRun.response['outbound.http.head'].ok).toBe(true);
    if (emptySseRun.response['outbound.http.head'].ok) {
      expect(emptySseRun.response['outbound.http.head'].value.status).toBe(200);
      expect(getHeader(emptySseRun.response['outbound.http.head'].value.headers, 'x-empty-trace')).toBe('empty-sse');
    }
    expect(emptySseRun.response.response.ok).toBe(false);
    if (!emptySseRun.response.response.ok) {
      expect(emptySseRun.response.response.error.kind).toBe('transport');
      if (emptySseRun.response.response.error.kind === 'transport') {
        expect(emptySseRun.response.response.error.error).toBeInstanceOf(UpstreamContractError);
        if (emptySseRun.response.response.error.error instanceof UpstreamContractError) {
          expect(emptySseRun.response.response.error.error.status).toBe(200);
          expect(emptySseRun.response.response.error.error.contentType).toBe('text/event-stream');
          expect(emptySseRun.response.response.error.error.bodySnippet).toBe('<empty>');
          expect(getHeader(emptySseRun.response.response.error.error.headers ?? [], 'x-empty-trace')).toBe('empty-sse');
        }
      }
    }

    // 2. Unexpected 200 SSE on scalar-only op -> discards SSE stream (cancelling socket & capture) and throws UpstreamContractError
    let sseCancelled = false;
    const scalarCaptureEvents: string[] = [];
    let scalarCaught: unknown;
    try {
      await runPipeline(
        buildClosedPipeline('openaiEmbeddings'),
        {
          upstream: stubUpstreamSnapshot(),
          model: stubUpstreamModel(),
          payload: { input: 'hello' },
        },
        stubUpstreamServices({
          http: {
            fetcher: () => async () => new Response(
              new ReadableStream<Uint8Array>({
                cancel() {
                  sseCancelled = true;
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            ),
            capture: (): HttpCaptureRecorder => ({
              recordResponse: head => { scalarCaptureEvents.push(`response:${head.status}`); },
              recordChunk: () => { scalarCaptureEvents.push('chunk'); },
              finish: () => { scalarCaptureEvents.push('finish'); },
              cancel: () => { scalarCaptureEvents.push('cancel'); },
              fail: () => { scalarCaptureEvents.push('fail'); },
            }),
          },
        }),
      );
    } catch (error) {
      scalarCaught = error;
    }

    expect(scalarCaught).toBeInstanceOf(UpstreamContractError);
    if (scalarCaught instanceof UpstreamContractError) {
      expect(scalarCaught.status).toBe(200);
      expect(scalarCaught.contentType).toBe('text/event-stream');
      expect(scalarCaught.bodySnippet).toBe('<event-stream>');
    }
    expect(sseCancelled).toBe(true);
    expect(scalarCaptureEvents).toEqual(['response:200', 'cancel']);

    // 3. Unexpected 200 non-SSE on stream-only op -> throws UpstreamContractError with bounded body snippet
    let streamCaught: unknown;
    try {
      await runPipeline(
        buildClosedPipeline('openaiChatCompletions'),
        {
          upstream: stubUpstreamSnapshot(),
          model: stubUpstreamModel(),
          payload: { messages: [{ role: 'user', content: 'hi' }] },
        },
        stubUpstreamServices({
          http: {
            fetcher: () => async () => new Response(`<html>${'E'.repeat(2048)}</html>`, {
              status: 200,
              headers: { 'content-type': 'text/html' },
            }),
          },
        }),
      );
    } catch (error) {
      streamCaught = error;
    }

    expect(streamCaught).toBeInstanceOf(UpstreamContractError);
    if (streamCaught instanceof UpstreamContractError) {
      expect(streamCaught.status).toBe(200);
      expect(streamCaught.contentType).toBe('text/html');
      expect(streamCaught.bodySnippet.startsWith('<html>EEEE')).toBe(true);
      expect(streamCaught.bodySnippet.endsWith('...[truncated]')).toBe(true);
      expect(streamCaught.bodySnippet.length).toBe(1024 + '...[truncated]'.length);
    }

    // 200 JSON on stream-only openaiResponses also throws UpstreamContractError.
    await expect(runPipeline(
      buildClosedPipeline('openaiResponses'),
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ id: 'resp-json', output: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    )).rejects.toBeInstanceOf(UpstreamContractError);
  });

  test('propagates E1, E2, and E3 transport and abort failures across all three stages', async () => {
    const rerankPipeline = buildClosedPipeline('rerank');

    // E1: failover transport error -> both head and response carry transport error; dialStartedAt present
    const failoverError = new HttpTransportError(new Error('ECONNREFUSED'));
    const e1TransportRun = await runPipeline(
      rerankPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw failoverError; },
        },
      }),
    );
    expect(typeof e1TransportRun.response['outbound.http.dialStartedAt']).toBe('number');
    expect(e1TransportRun.response['outbound.http.head']).toEqual({
      ok: false,
      error: { kind: 'transport', error: failoverError },
    });
    expect(e1TransportRun.response.response).toEqual({
      ok: false,
      error: { kind: 'transport', error: failoverError },
    });

    // E1: non-failover config error still throws
    const configError = new NonFailoverConfigError('bad proxy config');
    await expect(runPipeline(
      rerankPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw configError; },
        },
      }),
    )).rejects.toBe(configError);

    // E1: pre-dial abort -> returns value (never throws), head & response both aborted, no dialStartedAt
    const preAbortController = new AbortController();
    const preAbortReason = new Error('caller cancelled');
    preAbortController.abort(preAbortReason);
    const e1AbortRun = await runPipeline(
      rerankPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw new Error('must not dial'); },
        },
      }),
      { signal: preAbortController.signal },
    );
    expect('outbound.http.dialStartedAt' in e1AbortRun.response).toBe(false);
    expect(e1AbortRun.response['outbound.http.head']).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: preAbortReason },
    });
    expect(e1AbortRun.response.response).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: preAbortReason },
    });

    // E2: post-200 mid-body transport drop & mid-body abort preserve ok outbound.http.head
    const audioPipeline = buildClosedPipeline('openaiAudioTranscriptions');
    const midBodyDrop = new Error('connection dropped after 200 headers');
    const e2TransportRun = await runPipeline(
      audioPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { entries: [] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctrl.enqueue(textEncoder.encode('partial-'));
                    return;
                  }
                  ctrl.error(midBodyDrop);
                },
              }),
              { status: 200, headers: { 'x-request-id': 'audio-req-123' } },
            );
          },
        },
      }),
    );
    expect(e2TransportRun.response['outbound.http.head'].ok).toBe(true);
    if (e2TransportRun.response['outbound.http.head'].ok) {
      expect(e2TransportRun.response['outbound.http.head'].value.status).toBe(200);
      expect(getHeader(e2TransportRun.response['outbound.http.head'].value.headers, 'x-request-id')).toBe('audio-req-123');
    }
    expect(e2TransportRun.response.response).toEqual({
      ok: false,
      error: { kind: 'transport', error: midBodyDrop },
    });

    const e2AbortController = new AbortController();
    const e2AbortReason = new Error('client disconnected mid-scalar');
    const e2AbortRun = await runPipeline(
      audioPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { entries: [] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctrl.enqueue(textEncoder.encode('partial-'));
                  } else {
                    queueMicrotask(() => e2AbortController.abort(e2AbortReason));
                  }
                },
              }, { highWaterMark: 0 }),
              { status: 200, headers: { 'content-type': 'text/plain', 'x-request-id': 'audio-abort-1' } },
            );
          },
        },
      }),
      { signal: e2AbortController.signal },
    );
    expect(e2AbortRun.response['outbound.http.head'].ok).toBe(true);
    if (e2AbortRun.response['outbound.http.head'].ok) {
      expect(e2AbortRun.response['outbound.http.head'].value.status).toBe(200);
      expect(getHeader(e2AbortRun.response['outbound.http.head'].value.headers, 'x-request-id')).toBe('audio-abort-1');
    }
    expect(e2AbortRun.response.response).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: e2AbortReason },
    });

    // E3: SSE mid-stream abort, mid-stream socket reset, and O(1) unopened disposal through decoded stream
    const chatPipeline = buildClosedPipeline('openaiChatCompletions');

    const e3AbortController = new AbortController();
    const e3AbortReason = new Error('client hung up mid-sse');
    const e3AbortItems: Result<unknown, UpstreamStreamError>[] = [];
    await runPipeline(
      chatPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctrl.enqueue(textEncoder.encode(
                      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"part"}}]}\n\n',
                    ));
                  } else {
                    queueMicrotask(() => e3AbortController.abort(e3AbortReason));
                  }
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          },
        },
      }),
      {
        signal: e3AbortController.signal,
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            e3AbortItems.push(item);
          }
        },
      },
    );
    expect(e3AbortItems).toHaveLength(2);
    expect(e3AbortItems[0]?.ok).toBe(true);
    expect(e3AbortItems[1]).toEqual({ ok: false, error: { kind: 'aborted', reason: e3AbortReason } });

    const e3ResetError = new Error('socket reset mid-stream');
    const e3ResetItems: Result<unknown, UpstreamStreamError>[] = [];
    await runPipeline(
      chatPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            let pulls = 0;
            return new Response(
              new ReadableStream<Uint8Array>({
                pull(ctrl) {
                  pulls += 1;
                  if (pulls === 1) {
                    ctrl.enqueue(textEncoder.encode(
                      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"part"}}]}\n\n',
                    ));
                    return;
                  }
                  ctrl.error(e3ResetError);
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          },
        },
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            e3ResetItems.push(item);
          }
        },
      },
    );
    expect(e3ResetItems).toHaveLength(2);
    expect(e3ResetItems[0]?.ok).toBe(true);
    expect(e3ResetItems[1]).toEqual({
      ok: false,
      error: { kind: 'transport', error: { kind: 'transport', error: e3ResetError } },
    });

    // Unopened decoded stream cancellation via call cancel propagates through transformStream to cancel socket without pulling a byte.
    let unopenedPulls = 0;
    let unopenedCancelled = false;
    const unopenedRun = await runPipeline(
      chatPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                unopenedPulls += 1;
              },
              cancel() {
                unopenedCancelled = true;
              },
            }, { highWaterMark: 0 }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        onResponse: (res, _host, cancel) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          cancel();
        },
      },
    );
    expect(unopenedPulls).toBe(0);
    expect(unopenedCancelled).toBe(true);
    expect(unopenedRun.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('enforces stage invariants when inner stage omits body for ok head or supplies SSE body for non-2xx head', async () => {
    const space = upstreamOpSpaces.openaiChatCompletions;

    // Missing outbound.http.body when outbound.http.head is ok.
    const missingBodyPipeline = space.compose('test:invariant-missing-body', {
      request: UPSTREAM_CLOSED_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        createDecodeProtocolResponseStage('openaiChatCompletions'),
        space.stage.terminal({
          name: 'test:missing-body-stub',
          request: UPSTREAM_CLOSED_REQUEST,
          response: {
            'outbound.http.head': required,
            'outbound.http.body': optional,
          },
          execute: async () => ({
            'outbound.http.head': ok({ status: 200, headers: [] }),
          }),
        }),
      ],
    });

    await expect(runPipeline(
      missingBodyPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices(),
    )).rejects.toThrow('Invariant broken: outbound.http.body is missing for HTTP 200 response');

    // Non-2xx head with SSE body must discard stream and throw invariant error.
    let drained = false;
    let aborted = false;
    const non2xxSsePipeline = space.compose('test:invariant-non2xx-sse', {
      request: UPSTREAM_CLOSED_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        createDecodeProtocolResponseStage('openaiChatCompletions'),
        space.stage.terminal({
          name: 'test:non2xx-sse-stub',
          request: UPSTREAM_CLOSED_REQUEST,
          response: {
            'outbound.http.head': required,
            'outbound.http.body': required,
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<SseReadableFrame, HttpTransportFailure>>(scope, producer => {
              drained = true;
              if (producer.signal.aborted) {
                aborted = true;
              } else {
                producer.signal.addEventListener('abort', () => {
                  aborted = true;
                }, { once: true });
              }
              return (async function* () {})();
            });
            return {
              'outbound.http.head': ok({ status: 500, headers: [['content-type', 'text/event-stream']] }),
              'outbound.http.body': carryResources(ok(sseHttpBody(stream)), stream),
            };
          },
        }),
      ],
    });

    await expect(runPipeline(
      non2xxSsePipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices(),
    )).rejects.toThrow('Invariant broken: non-2xx HTTP 500 response must not carry an SSE stream');
    expect(drained).toBe(true);
    expect(aborted).toBe(true);
  });
});
