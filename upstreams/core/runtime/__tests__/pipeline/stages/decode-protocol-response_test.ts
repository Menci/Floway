import { describe, expect, test, vi } from 'vitest';

import { decodeJsonObjectFromBufferedBody } from '../../../src/http/body.ts';
import {
  UpstreamContractError,
  type HttpCaptureRecorder,
  type HttpResponseHead,
} from '../../../src/http/types.ts';
import { transportError } from '../../../src/pipeline/error.ts';
import {
  PROTOCOL_OPS,
  type OperationStreamError,
  type ProtocolOp,
} from '../../../src/pipeline/ops.ts';
import {
  OPERATION_RESPONSE,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type ProtocolOperationResult,
  type UpstreamPipelineMap,
} from '../../../src/pipeline/space.ts';
import {
  createDecodeOpenAIResponsesStage,
  createDecodeProtocolResponseStage,
} from '../../../src/pipeline/stages/decode-protocol-response.ts';
import { sendHttpStage } from '../../../src/pipeline/stages/send-http.ts';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import { HTTP_TRANSPORT_FAILURE, HttpTransportError } from '@floway-dev/http';
import { createLazyText, isRawNumber, type LazyTextBlobStore } from '@floway-dev/json-shared';
import {
  compose,
  createStream,
  defineStep,
  err,
  getHeader,
  getHeaders,
  isStream,
  ok,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import { type HttpRequestBody } from '@floway-dev/protocols/common';
import {
  requireDecisionTarget,
  requireRerankTarget,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream-shared';

const textEncoder = new TextEncoder();

class NonFailoverConfigError extends Error {
  override readonly name = 'NonFailoverConfigError';
  readonly [HTTP_TRANSPORT_FAILURE] = false;
}

const createPrepareStage = (op: ProtocolOp) =>
  defineStep({
    name: `test:${PROTOCOL_OPS[op].slug}:prepare`,
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
      },
      provides: {
        'outbound.http.url': required<string>(),
        'outbound.http.method': required<string>(),
        'outbound.http.headers': required<HttpHeaders>(),
        'outbound.http.body': required<HttpRequestBody>(),
      },
    },
    execute: async (req, scope) => await scope.next({
      ...req,
      'outbound.http.url': `https://api.example.test/${PROTOCOL_OPS[op].slug}`,
      'outbound.http.method': 'POST',
      'outbound.http.headers': [['content-type', 'application/json']],
      'outbound.http.body': { kind: 'none' },
    }),
  });

const defaultPipelines = {
  openaiChatCompletions: compose({
    name: `test:${PROTOCOL_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('openaiChatCompletions'),
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      sendHttpStage,
    ],
  }),
  openaiResponses: compose({
    name: `test:${PROTOCOL_OPS.openaiResponses.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('openaiResponses'),
      createDecodeOpenAIResponsesStage(),
      sendHttpStage,
    ],
  }),
  geminiGenerateContent: compose({
    name: `test:${PROTOCOL_OPS.geminiGenerateContent.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('geminiGenerateContent'),
      createDecodeProtocolResponseStage('geminiGenerateContent'),
      sendHttpStage,
    ],
  }),
  geminiGenerateContentCountTokens: compose({
    name: `test:${PROTOCOL_OPS.geminiGenerateContentCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('geminiGenerateContentCountTokens'),
      createDecodeProtocolResponseStage('geminiGenerateContentCountTokens'),
      sendHttpStage,
    ],
  }),
  openaiCompletions: compose({
    name: `test:${PROTOCOL_OPS.openaiCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiCompletions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('openaiCompletions'),
      createDecodeProtocolResponseStage('openaiCompletions'),
      sendHttpStage,
    ],
  }),
  openaiEmbeddings: compose({
    name: `test:${PROTOCOL_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('openaiEmbeddings'),
      createDecodeProtocolResponseStage('openaiEmbeddings'),
      sendHttpStage,
    ],
  }),
  openaiImagesGenerations: compose({
    name: `test:${PROTOCOL_OPS.openaiImagesGenerations.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesGenerations],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('openaiImagesGenerations'),
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      sendHttpStage,
    ],
  }),
  openaiImagesEdits: compose({
    name: `test:${PROTOCOL_OPS.openaiImagesEdits.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesEdits],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('openaiImagesEdits'),
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      sendHttpStage,
    ],
  }),
  openaiAudioTranscriptions: compose({
    name: `test:${PROTOCOL_OPS.openaiAudioTranscriptions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('openaiAudioTranscriptions'),
      createDecodeProtocolResponseStage('openaiAudioTranscriptions'),
      sendHttpStage,
    ],
  }),
  rerank: compose({
    name: `test:${PROTOCOL_OPS.rerank.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.rerank],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('rerank'),
      createDecodeProtocolResponseStage('rerank'),
      sendHttpStage,
    ],
  }),
  decision: compose({
    name: `test:${PROTOCOL_OPS.decision.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.decision],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('decision'),
      createDecodeProtocolResponseStage('decision'),
      sendHttpStage,
    ],
  }),
  alphaSearch: compose({
    name: `test:${PROTOCOL_OPS.alphaSearch.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.alphaSearch],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createPrepareStage('alphaSearch'),
      createDecodeProtocolResponseStage('alphaSearch'),
      sendHttpStage,
    ],
  }),
};

describe('createDecodeProtocolResponseStage', () => {
  test('composes pipelines with and without inbound headers contravariantly into UpstreamPipelineMap and exposes head on response while consuming outbound.http.response', async () => {
    const pipelines = {
      openaiChatCompletions: compose({
        name: 'test:with-inbound-chat',
        spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
        request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
        response: OPERATION_RESPONSE,
        stages: [
          createPrepareStage('openaiChatCompletions'),
          createDecodeProtocolResponseStage('openaiChatCompletions'),
          sendHttpStage,
        ],
      }),
      openaiResponses: compose({
        name: 'test:responses',
        spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
        request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
        response: OPERATION_RESPONSE,
        stages: [
          createPrepareStage('openaiResponses'),
          createDecodeOpenAIResponsesStage(),
          sendHttpStage,
        ],
      }),
      anthropicMessages: compose({
        name: 'test:anthropic',
        spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
        request: UPSTREAM_ANTHROPIC_REQUEST,
        response: OPERATION_RESPONSE,
        stages: [
          createPrepareStage('anthropicMessages'),
          createDecodeProtocolResponseStage('anthropicMessages'),
          sendHttpStage,
        ],
      }),
      anthropicMessagesCountTokens: compose({
        name: 'test:with-inbound-anthropic-count',
        spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
        request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
        response: OPERATION_RESPONSE,
        stages: [
          createPrepareStage('anthropicMessagesCountTokens'),
          createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
          sendHttpStage,
        ],
      }),
      rerank: defaultPipelines.rerank,
      decision: defaultPipelines.decision,
    } satisfies UpstreamPipelineMap;

    expect(Object.keys(pipelines)).toHaveLength(6);

    // Outer observer stage inspects response.value.head while forwarding stream response intact.
    const observedOuterHeads: HttpResponseHead[] = [];
    const observeHeadStage = defineStep({
      name: 'test:observe-head-step',
      response: {
        needs: {
          response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
        },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        if (res.response.ok) {
          observedOuterHeads.push(res.response.value.head);
        }
        return res;
      },
    });
    const observedPipeline = compose({
      name: 'test:observe-head',
      spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
      request: UPSTREAM_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        observeHeadStage,
        createPrepareStage('openaiChatCompletions'),
        createDecodeProtocolResponseStage('openaiChatCompletions'),
        sendHttpStage,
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
          expect('outbound.http.response' in res).toBe(false);
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          expect(res.response.value.head.status).toBe(200);
          expect(getHeader(res.response.value.head.headers, 'x-upstream-req')).toBe('req-77');
          for await (const item of host.open(res.response.value.body)) {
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
      defaultPipelines.openaiChatCompletions,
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
          for await (const item of host.open(res.response.value.body)) {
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
    const responsesRun = await runPipeline(
      defaultPipelines.openaiResponses,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] },
        action: 'generate',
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
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok) responsesEventTypes.push(item.value.type);
          }
        },
      },
    );
    expect(responsesEventTypes).toEqual(['response.created', 'response.in_progress', 'response.completed']);
    expect(typeof responsesRun.response['outbound.dialStartedAt']).toBe('number');

    // 3. Anthropic Messages: completes immediately on message_stop while HTTP body stays open.
    let anthropicCancelled = false;
    const anthropicPipeline = compose({
      name: 'test:anthropic-messages',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        createPrepareStage('anthropicMessages'),
        createDecodeProtocolResponseStage('anthropicMessages'),
        sendHttpStage,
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
          for await (const item of host.open(res.response.value.body)) {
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
      defaultPipelines.geminiGenerateContent,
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
          for await (const item of host.open(res.response.value.body)) {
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
    const customStreamPipeline = compose({
      name: 'test:gemini-custom-stream',
      spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
      request: UPSTREAM_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        createPrepareStage('geminiGenerateContent'),
        createDecodeProtocolResponseStage('geminiGenerateContent', {
          stream: () => async function* (frames) {
            for await (const frame of frames) {
              if (!frame.ok) return;
              yield ok({
                candidates: [{ content: { role: 'model', parts: [{ text: `custom:${frame.value.data}` }] }, finishReason: 'STOP' }],
              });
            }
          },
        }),
        sendHttpStage,
      ],
    });
    const customStreamEvents: string[] = [];
    await runPipeline(
      customStreamPipeline,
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
          for await (const item of host.open(res.response.value.body)) {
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
    // 1. openaiResponses action='compact' default + custom compact override + SSE rejection
    const compactionBody = {
      id: 'cmp-1',
      object: 'response.compaction' as const,
      created_at: 1,
      output: [{ type: 'compaction' as const, id: 'c-1', encrypted_content: 'enc-blob' }],
    };
    const compactEvents: unknown[] = [];
    const compactRun = await runPipeline(
      defaultPipelines.openaiResponses,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] },
        action: 'compact',
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(compactionBody), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          expect(res.response.value.head.status).toBe(200);
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok) compactEvents.push(item.value);
          }
        },
      },
    );
    expect(typeof compactRun.response['outbound.dialStartedAt']).toBe('number');
    expect(compactEvents.map(event => (event as { type: string }).type)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.output_item.done',
      'response.completed',
    ]);
    expect((compactEvents.at(-1) as { response: unknown }).response).toEqual(compactionBody);

    const reshapedCompactPipeline = compose({
      name: 'test:compact-custom-decoder',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        createPrepareStage('openaiResponses'),
        createDecodeOpenAIResponsesStage({
          compact: (body, { head }) => {
            const parsed = decodeJsonObjectFromBufferedBody<{ readonly id: string }>(body, head);
            if (!parsed.ok) return transportError(parsed.error, head);
            return ok({
              id: `reshaped-${parsed.value.id}`,
              object: 'response.compaction',
              created_at: 42,
              output: [],
            });
          },
        }),
        sendHttpStage,
      ],
    });
    let reshapedTerminalId: string | undefined;
    await runPipeline(
      reshapedCompactPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [] },
        action: 'compact',
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ id: 'raw-9' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          expect(res.response.value.head.status).toBe(200);
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok && item.value.type === 'response.completed') {
              reshapedTerminalId = item.value.response.id;
            }
          }
        },
      },
    );
    expect(reshapedTerminalId).toBe('reshaped-raw-9');

    const compactSseRun = await runPipeline(
      defaultPipelines.openaiResponses,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [] },
        action: 'compact',
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response('data: {}\n\n', {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
        },
      }),
    );
    expect(compactSseRun.response.response.ok).toBe(false);
    if (!compactSseRun.response.response.ok) {
      expect(compactSseRun.response.response.error.kind).toBe('transport');
      if (compactSseRun.response.response.error.kind === 'transport') {
        expect(compactSseRun.response.response.error.error).toBeInstanceOf(UpstreamContractError);
      }
    }

    // 2. Count tokens & embeddings scalar JSON objects
    const embeddingsRun = await runPipeline(
      defaultPipelines.openaiEmbeddings,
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
    expect(embeddingsRun.response.response.ok).toBe(true);
    if (embeddingsRun.response.response.ok) {
      expect(embeddingsRun.response.response.value.head.status).toBe(200);
      expect(embeddingsRun.response.response.value.body).toEqual({ object: 'list', data: [] });
    }

    const geminiCountRun = await runPipeline(
      defaultPipelines.geminiGenerateContentCountTokens,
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
    expect(geminiCountRun.response.response.ok).toBe(true);
    if (geminiCountRun.response.response.ok) {
      expect(geminiCountRun.response.response.value.head.status).toBe(200);
      expect(geminiCountRun.response.response.value.body).toEqual({ totalTokens: 12 });
    }

    // 3. Passthrough BufferedHttpBody scalar op: alphaSearch
    const alphaRun = await runPipeline(
      defaultPipelines.alphaSearch,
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
    expect(alphaRun.response.response.ok).toBe(true);
    if (alphaRun.response.response.ok) {
      expect(alphaRun.response.response.value.head.status).toBe(204);
      expect(alphaRun.response.response.value.body).toEqual({ kind: 'none' });
    }

    // 4. Malformed / empty / non-object JSON on JSON-object scalar op returns transport OperationError wrapping UpstreamContractError + real 2xx head.
    const embeddingsPipeline = defaultPipelines.openaiEmbeddings;
    for (const body of ['', '   ', '{broken', '"just-a-string"', '[1, 2, 3]']) {
      const malformedRun = await runPipeline(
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
              headers: { 'content-type': 'application/json', 'x-embed-trace': 'bad-json' },
            }),
          },
        }),
      );
      expect(malformedRun.response.response.ok).toBe(false);
      if (!malformedRun.response.response.ok) {
        expect(malformedRun.response.response.error.kind).toBe('transport');
        if (malformedRun.response.response.error.kind === 'transport') {
          expect(malformedRun.response.response.error.head?.status).toBe(200);
          expect(getHeader(malformedRun.response.response.error.head?.headers ?? [], 'x-embed-trace')).toBe('bad-json');
          expect(malformedRun.response.response.error.error).toBeInstanceOf(UpstreamContractError);
          if (malformedRun.response.response.error.error instanceof UpstreamContractError) {
            expect(malformedRun.response.response.error.error.status).toBe(200);
            expect(malformedRun.response.response.error.error.contentType).toBe('application/json');
            expect(getHeader(malformedRun.response.response.error.error.headers ?? [], 'x-embed-trace')).toBe('bad-json');
          }
        }
      }
    }
  });

  test('dispatches hybrid ops (completions, images, audio) from actual response media type regardless of payload stream flag', async () => {
    // 1. openaiCompletions (scalar, stream, and JSON response to stream: true payload)
    const completionsPipeline = defaultPipelines.openaiCompletions;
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
    expect(cmplScalar.response.response.ok && !isStream(cmplScalar.response.response.value.body)).toBe(true);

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
          if (!res.response.ok || !isStream(res.response.value.body)) return;
          for await (const item of host.open(res.response.value.body)) {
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
    expect(jsonForStreamingPayload.response.response.ok && !isStream(jsonForStreamingPayload.response.response.value.body)).toBe(true);

    // 2. openaiImagesGenerations
    const imgGenPipeline = defaultPipelines.openaiImagesGenerations;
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
    expect(imgGenScalar.response.response.ok && !isStream(imgGenScalar.response.response.value.body)).toBe(true);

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
          if (!res.response.ok || !isStream(res.response.value.body)) return;
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok && typeof item.value.event.type === 'string') imgGenEvents.push(item.value.event.type);
          }
        },
      },
    );
    expect(imgGenEvents).toEqual(['image_generation.completed']);

    // 3. openaiImagesEdits (scalar + stream with boolean true and string 'true')
    const imgEditPipeline = defaultPipelines.openaiImagesEdits;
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
    expect(imgEditScalar.response.response.ok && !isStream(imgEditScalar.response.response.value.body)).toBe(true);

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
            if (!res.response.ok || !isStream(res.response.value.body)) return;
            for await (const item of host.open(res.response.value.body)) {
              if (item.ok && typeof item.value.event.type === 'string') editEvents.push(item.value.event.type);
            }
          },
        },
      );
      expect(editEvents).toEqual(['image_edit.completed']);
    }

    // 4. openaiAudioTranscriptions (buffered text + SSE stream)
    const audioPipeline = defaultPipelines.openaiAudioTranscriptions;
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
    expect(audioScalar.response.response.ok).toBe(true);
    if (audioScalar.response.response.ok) {
      expect(audioScalar.response.response.value.head.status).toBe(200);
      expect(audioScalar.response.response.value.body).toEqual({ kind: 'text', text: 'transcribed hello' });
    }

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
          if (!res.response.ok || !isStream(res.response.value.body)) return;
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok && 'type' in item.value.event && typeof item.value.event.type === 'string') {
              audioEvents.push(item.value.event.type);
            }
          }
        },
      },
    );
    expect(audioEvents).toEqual(['transcript.text.done']);
  });

  test('classifies protocol errors for OpenAI, OpenAI Responses, Anthropic, and Gemini (including [{ error }] unwrap and RPC status normalization)', async () => {
    // 1. OpenAIErrorBody + multi-line header preservation on error.head
    const openaiErrBody = { error: { message: 'rate limit reached', type: 'rate_limit_error', code: 'rate_limit_exceeded' } };
    const openaiErrRun = await runPipeline(
      defaultPipelines.openaiChatCompletions,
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
    expect(openaiErrRun.response.response.ok).toBe(false);
    if (!openaiErrRun.response.response.ok) {
      expect(openaiErrRun.response.response.error.kind).toBe('protocol');
      if (openaiErrRun.response.response.error.kind === 'protocol') {
        expect(openaiErrRun.response.response.error.head.status).toBe(429);
        expect(getHeader(openaiErrRun.response.response.error.head.headers, 'retry-after')).toBe('30');
        expect(getHeaders(openaiErrRun.response.response.error.head.headers, 'set-cookie')).toEqual(['k1=v1', 'k2=v2']);
        expect(openaiErrRun.response.response.error.error).toEqual(openaiErrBody);
      }
    }

    // 2. OpenAIResponsesErrorBody: both nested OpenAIErrorBody and flat OpenAIResponsesFlatErrorBody
    const responsesPipeline = defaultPipelines.openaiResponses;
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
          action: 'generate',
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
      expect(run.response.response.ok).toBe(false);
      if (!run.response.response.ok) {
        expect(run.response.response.error.kind).toBe('protocol');
        if (run.response.response.error.kind === 'protocol') {
          expect(run.response.response.error.head.status).toBe(400);
          expect(run.response.response.error.error).toEqual(body);
        }
      }
    }

    // 3. AnthropicErrorBody
    const anthropicPipeline = compose({
      name: 'test:anthropic-errors',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        createPrepareStage('anthropicMessages'),
        createDecodeProtocolResponseStage('anthropicMessages'),
        sendHttpStage,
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
    expect(anthropicErrRun.response.response.ok).toBe(false);
    if (!anthropicErrRun.response.response.ok) {
      expect(anthropicErrRun.response.response.error.kind).toBe('protocol');
      if (anthropicErrRun.response.response.error.kind === 'protocol') {
        expect(anthropicErrRun.response.response.error.head.status).toBe(529);
        expect(anthropicErrRun.response.response.error.error).toEqual(anthropicErrBody);
      }
    }

    // 4. GoogleRpcErrorResponse: direct object, [{ error }] array unwrap, and RPC status normalization
    const geminiPipeline = defaultPipelines.geminiGenerateContent;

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
    expect(directGeminiRun.response.response.ok).toBe(false);
    if (!directGeminiRun.response.response.ok) {
      expect(directGeminiRun.response.response.error.kind).toBe('protocol');
      if (directGeminiRun.response.response.error.kind === 'protocol') {
        expect(directGeminiRun.response.response.error.head.status).toBe(429);
        expect(getHeader(directGeminiRun.response.response.error.head.headers, 'x-google-trace')).toBe('g-1');
        expect(directGeminiRun.response.response.error.error).toEqual(directGeminiErr);
      }
    }

    // Single-element array wrapped [{ error }] preserves wire HTTP status even when body error.code differs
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
    expect(arrayGeminiRun.response.response.ok).toBe(false);
    if (!arrayGeminiRun.response.response.ok) {
      expect(arrayGeminiRun.response.response.error.kind).toBe('protocol');
      if (arrayGeminiRun.response.response.error.kind === 'protocol') {
        expect(arrayGeminiRun.response.response.error.head.status).toBe(400);
        expect(getHeader(arrayGeminiRun.response.response.error.head.headers, 'x-google-trace')).toBe('g-2');
        expect(arrayGeminiRun.response.response.error.error).toEqual(arrayGeminiErr);
      }
    }

    // Out-of-range gRPC error.code (e.g., 16 = UNAUTHENTICATED on HTTP 401) preserves wire HTTP status 401
    const grpcCodeErr = { error: { code: 16, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } };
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
            status: 401,
            headers: { 'content-type': 'application/json', 'x-google-trace': 'g-3' },
          }),
        },
      }),
    );
    expect(grpcCodeRun.response.response.ok).toBe(false);
    if (!grpcCodeRun.response.response.ok) {
      expect(grpcCodeRun.response.response.error.kind).toBe('protocol');
      if (grpcCodeRun.response.response.error.kind === 'protocol') {
        expect(grpcCodeRun.response.response.error.head.status).toBe(401);
        expect(getHeader(grpcCodeRun.response.response.error.head.headers, 'x-google-trace')).toBe('g-3');
        expect(grpcCodeRun.response.response.error.error).toEqual(grpcCodeErr);
      }
    }
  });

  test('falls back to raw OperationError for non-protocol JSON, HTML/text, empty error bodies, and raw-only ops (rerank, decision)', async () => {
    // Non-protocol JSON on OpenAI op -> raw json
    const nonProtoJsonRun = await runPipeline(
      defaultPipelines.openaiEmbeddings,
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
    expect(nonProtoJsonRun.response.response.ok).toBe(false);
    if (!nonProtoJsonRun.response.response.ok) {
      expect(nonProtoJsonRun.response.response.error.kind).toBe('raw');
      if (nonProtoJsonRun.response.response.error.kind === 'raw') {
        expect(nonProtoJsonRun.response.response.error.head.status).toBe(504);
        expect(nonProtoJsonRun.response.response.error.body).toEqual({
          kind: 'json',
          value: { message: 'gateway timeout' },
        });
      }
    }

    // HTML error page -> raw text
    const htmlErrRun = await runPipeline(
      defaultPipelines.openaiChatCompletions,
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
    expect(htmlErrRun.response.response.ok).toBe(false);
    if (!htmlErrRun.response.response.ok) {
      expect(htmlErrRun.response.response.error.kind).toBe('raw');
      if (htmlErrRun.response.response.error.kind === 'raw') {
        expect(htmlErrRun.response.response.error.head.status).toBe(502);
        expect(htmlErrRun.response.response.error.body).toEqual({
          kind: 'text',
          text: '<html><body>502 Bad Gateway</body></html>',
        });
      }
    }

    // Empty non-2xx body -> raw none
    const emptyErrRun = await runPipeline(
      defaultPipelines.openaiChatCompletions,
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
    expect(emptyErrRun.response.response.ok).toBe(false);
    if (!emptyErrRun.response.response.ok) {
      expect(emptyErrRun.response.response.error.kind).toBe('raw');
      if (emptyErrRun.response.response.error.kind === 'raw') {
        expect(emptyErrRun.response.response.error.head.status).toBe(503);
        expect(emptyErrRun.response.response.error.body).toEqual({ kind: 'none' });
      }
    }

    // Multi-element array on Gemini does not match single-element unwrap -> raw json
    const multiGeminiErr = [
      { error: { code: 400, message: 'a', status: 'INVALID_ARGUMENT' } },
      { error: { code: 400, message: 'b', status: 'INVALID_ARGUMENT' } },
    ];
    const multiGeminiRun = await runPipeline(
      defaultPipelines.geminiGenerateContent,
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
    expect(multiGeminiRun.response.response.ok).toBe(false);
    if (!multiGeminiRun.response.response.ok) {
      expect(multiGeminiRun.response.response.error.kind).toBe('raw');
      if (multiGeminiRun.response.response.error.kind === 'raw') {
        expect(multiGeminiRun.response.response.error.head.status).toBe(400);
        expect(multiGeminiRun.response.response.error.body).toEqual({ kind: 'json', value: multiGeminiErr });
      }
    }

    // rerank and decision always classify errors as raw even when shaped like OpenAIErrorBody
    const openaiShaped = { error: { message: 'bad rerank input', type: 'invalid_request_error' } };
    const rerankErrRun = await runPipeline(
      defaultPipelines.rerank,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ rerankTarget: { protocol: 'cohere-v2' } }),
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
    expect(rerankErrRun.response.response.ok).toBe(false);
    if (!rerankErrRun.response.response.ok) {
      expect(rerankErrRun.response.response.error.kind).toBe('raw');
      if (rerankErrRun.response.response.error.kind === 'raw') {
        expect(rerankErrRun.response.response.error.head.status).toBe(400);
        expect(rerankErrRun.response.response.error.body).toEqual({ kind: 'json', value: openaiShaped });
      }
    }

    const decisionErrRun = await runPipeline(
      defaultPipelines.decision,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ decisionTarget: { protocol: 'openai-decisions' } }),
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
    expect(decisionErrRun.response.response.ok).toBe(false);
    if (!decisionErrRun.response.response.ok) {
      expect(decisionErrRun.response.response.error.kind).toBe('raw');
      if (decisionErrRun.response.response.error.kind === 'raw') {
        expect(decisionErrRun.response.response.error.head.status).toBe(422);
        expect(decisionErrRun.response.response.error.body).toEqual({ kind: 'json', value: openaiShaped });
      }
    }
  });

  test('decodes decision and rerank 2xx bodies via model targets and maps malformed 2xx payloads to UpstreamContractError transport errors', async () => {
    // 0. requireDecisionTarget / requireRerankTarget throw when missing on model
    const bareModel = stubUpstreamModel({ id: 'missing-target-model' });
    expect(() => requireDecisionTarget(bareModel)).toThrow('Model missing-target-model has no decision target');
    expect(() => requireRerankTarget(bareModel)).toThrow('Model missing-target-model has no rerank target');
    await expect(runPipeline(
      defaultPipelines.rerank,
      {
        upstream: stubUpstreamSnapshot(),
        model: bareModel,
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ results: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    )).rejects.toThrow('Model missing-target-model has no rerank target');
    await expect(runPipeline(
      defaultPipelines.decision,
      {
        upstream: stubUpstreamSnapshot(),
        model: bareModel,
        payload: {
          sourceProtocol: 'openai-decisions',
          raw: {},
          state: { kind: 'text', value: 'hello' },
          questions: [],
        },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ answers: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    )).rejects.toThrow('Model missing-target-model has no decision target');

    // 1. Rerank canonical 2xx decoding (cohere-v2 and voyage-v1 target protocols)
    const cohereRaw = {
      id: 'rr-1',
      results: [{ index: 0, relevance_score: 0.9 }],
      meta: { billed_units: { search_units: 1 }, tokens: { input_tokens: 42 } },
    };
    const cohereRun = await runPipeline(
      defaultPipelines.rerank,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ rerankTarget: { protocol: 'cohere-v2' } }),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(cohereRaw), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-rerank-trace': 'rr-cohere' },
          }),
        },
      }),
    );
    expect(cohereRun.response.response.ok).toBe(true);
    if (cohereRun.response.response.ok) {
      expect(cohereRun.response.response.value.head.status).toBe(200);
      expect(getHeader(cohereRun.response.response.value.head.headers, 'x-rerank-trace')).toBe('rr-cohere');
      expect(cohereRun.response.response.value.body).toEqual({
        raw: cohereRaw,
        id: 'rr-1',
        results: [{ index: 0, relevanceScore: 0.9 }],
        totalTokens: 42,
        searchUnits: 1,
      });
    }

    const voyageRaw = {
      object: 'list',
      model: 'rerank-2',
      data: [{ index: 1, relevance_score: 0.75 }],
      usage: { total_tokens: 18 },
    };
    const voyageRun = await runPipeline(
      defaultPipelines.rerank,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ rerankTarget: { protocol: 'voyage-v1' } }),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['a', 'b'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(voyageRaw), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(voyageRun.response.response.ok).toBe(true);
    if (voyageRun.response.response.ok) {
      expect(voyageRun.response.response.value.body).toEqual({
        raw: voyageRaw,
        model: 'rerank-2',
        results: [{ index: 1, relevanceScore: 0.75 }],
        totalTokens: 18,
      });
    }

    // 2. Rerank malformed 2xx -> transport OperationError wrapping UpstreamContractError + real 2xx head
    for (const [label, body, contentType, expectedMessage] of [
      ['non-json', 'plain-rerank', 'text/plain', 'Rerank response body must be valid JSON'],
      ['non-object', '[1,2,3]', 'application/json', 'Rerank response body must be an object'],
      ['bad-shape', JSON.stringify({ results: 'not-an-array' }), 'application/json', 'results must be an array'],
    ] as const) {
      const malformedRun = await runPipeline(
        defaultPipelines.rerank,
        {
          upstream: stubUpstreamSnapshot(),
          model: stubUpstreamModel({ rerankTarget: { protocol: 'cohere-v2' } }),
          payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
        },
        stubUpstreamServices({
          http: {
            fetcher: () => async () => new Response(body, {
              status: 200,
              headers: { 'content-type': contentType, 'x-rerank-case': label },
            }),
          },
        }),
      );
      expect(malformedRun.response.response.ok).toBe(false);
      if (!malformedRun.response.response.ok) {
        expect(malformedRun.response.response.error.kind).toBe('transport');
        if (malformedRun.response.response.error.kind === 'transport') {
          expect(malformedRun.response.response.error.head?.status).toBe(200);
          expect(getHeader(malformedRun.response.response.error.head?.headers ?? [], 'x-rerank-case')).toBe(label);
          expect(malformedRun.response.response.error.error).toBeInstanceOf(UpstreamContractError);
          if (malformedRun.response.response.error.error instanceof UpstreamContractError) {
            expect(malformedRun.response.response.error.error.message).toBe(expectedMessage);
            expect(malformedRun.response.response.error.error.status).toBe(200);
            expect(malformedRun.response.response.error.error.contentType).toBe(contentType);
            expect(getHeader(malformedRun.response.response.error.error.headers ?? [], 'x-rerank-case')).toBe(label);
          }
        }
      }
    }

    // 3. Decision canonical 2xx decoding (openai-decisions with raw number token + typesafe-systemone)
    const openaiDecisionRun = await runPipeline(
      defaultPipelines.decision,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ decisionTarget: { protocol: 'openai-decisions' } }),
        payload: {
          sourceProtocol: 'openai-decisions',
          raw: {},
          state: { kind: 'text', value: 'hello' },
          questions: [],
        },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            '{"model":"decision-v1","answers":[{"type":"predicate","name":"safe","probability":1.0}],"usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":40,"cache_write_tokens":10},"output_tokens":5}}',
            {
              status: 200,
              headers: { 'content-type': 'application/json', 'x-decision-trace': 'dec-oai' },
            },
          ),
        },
      }),
    );
    expect(openaiDecisionRun.response.response.ok).toBe(true);
    if (openaiDecisionRun.response.response.ok) {
      expect(openaiDecisionRun.response.response.value.head.status).toBe(200);
      expect(getHeader(openaiDecisionRun.response.response.value.head.headers, 'x-decision-trace')).toBe('dec-oai');
      expect(openaiDecisionRun.response.response.value.body.model).toBe('decision-v1');
      expect(openaiDecisionRun.response.response.value.body.usage).toEqual({
        inputTokens: 100,
        cachedTokens: 40,
        cacheWriteTokens: 10,
        outputTokens: 5,
      });
      expect(openaiDecisionRun.response.response.value.body.answers).toHaveLength(1);
      const answer = openaiDecisionRun.response.response.value.body.answers[0];
      expect(answer?.type).toBe('noul');
      if (answer?.type === 'noul') {
        expect(answer.name).toBe('safe');
        expect(isRawNumber(answer.noul)).toBe(true);
        expect(JSON.stringify(answer.noul)).toBe('1.0');
      }
    }

    const systemOneRaw = {
      model: 'sysone-1',
      answers: { approved: { type: 'noul', noul: 0.8 } },
    };
    const systemOneRun = await runPipeline(
      defaultPipelines.decision,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ decisionTarget: { protocol: 'typesafe-systemone' } }),
        payload: {
          sourceProtocol: 'openai-decisions',
          raw: {},
          state: { kind: 'text', value: 'hello' },
          questions: [],
        },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify(systemOneRaw), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    );
    expect(systemOneRun.response.response.ok).toBe(true);
    if (systemOneRun.response.response.ok) {
      expect(systemOneRun.response.response.value.body).toEqual({
        raw: systemOneRaw,
        model: 'sysone-1',
        answers: [{ type: 'noul', name: 'approved', noul: 0.8 }],
        usage: {},
      });
    }

    // 4. Decision malformed 2xx (non-JSON, non-object, invalid schema, invalid usage bounds) -> transport OperationError wrapping UpstreamContractError + real 2xx head
    for (const [label, body, contentType, expectedMessage] of [
      ['non-json', 'plain-decision', 'text/plain', 'Decision response body must be valid JSON'],
      ['non-object', '[1,2,3]', 'application/json', 'Decision response body must be an object'],
      ['bad-shape', JSON.stringify({ answers: 'not-an-array' }), 'application/json', 'answers must be an array'],
      [
        'invalid-usage-bounds',
        JSON.stringify({
          answers: [{ type: 'predicate', name: 'safe', probability: 0.5 }],
          usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 8, cache_write_tokens: 5 } },
        }),
        'application/json',
        'cache token counts exceed inclusive input tokens: 10 - 8 - 5',
      ],
    ] as const) {
      const malformedRun = await runPipeline(
        defaultPipelines.decision,
        {
          upstream: stubUpstreamSnapshot(),
          model: stubUpstreamModel({ decisionTarget: { protocol: 'openai-decisions' } }),
          payload: {
            sourceProtocol: 'openai-decisions',
            raw: {},
            state: { kind: 'text', value: 'hello' },
            questions: [],
          },
        },
        stubUpstreamServices({
          http: {
            fetcher: () => async () => new Response(body, {
              status: 200,
              headers: { 'content-type': contentType, 'x-decision-case': label },
            }),
          },
        }),
      );
      expect(malformedRun.response.response.ok).toBe(false);
      if (!malformedRun.response.response.ok) {
        expect(malformedRun.response.response.error.kind).toBe('transport');
        if (malformedRun.response.response.error.kind === 'transport') {
          expect(malformedRun.response.response.error.head?.status).toBe(200);
          expect(getHeader(malformedRun.response.response.error.head?.headers ?? [], 'x-decision-case')).toBe(label);
          expect(malformedRun.response.response.error.error).toBeInstanceOf(UpstreamContractError);
          if (malformedRun.response.response.error.error instanceof UpstreamContractError) {
            expect(malformedRun.response.response.error.error.message).toBe(expectedMessage);
            expect(malformedRun.response.response.error.error.status).toBe(200);
            expect(malformedRun.response.response.error.error.contentType).toBe(contentType);
            expect(getHeader(malformedRun.response.response.error.error.headers ?? [], 'x-decision-case')).toBe(label);
          }
        }
      }
    }
  });

  test('handles bodyless 200 SSE contract error, unexpected SSE on scalar op, and unexpected non-SSE on stream-only op', async () => {
    // 1. Bodyless 200 SSE on streaming/hybrid op -> transport OperationError wrapping UpstreamContractError + ok head
    let finishedCapture = false;
    const emptySseRun = await runPipeline(
      defaultPipelines.openaiAudioTranscriptions,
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
    expect(emptySseRun.response.response.ok).toBe(false);
    if (!emptySseRun.response.response.ok) {
      expect(emptySseRun.response.response.error.kind).toBe('transport');
      if (emptySseRun.response.response.error.kind === 'transport') {
        expect(emptySseRun.response.response.error.head?.status).toBe(200);
        expect(getHeader(emptySseRun.response.response.error.head?.headers ?? [], 'x-empty-trace')).toBe('empty-sse');
        expect(emptySseRun.response.response.error.error).toBeInstanceOf(UpstreamContractError);
        if (emptySseRun.response.response.error.error instanceof UpstreamContractError) {
          expect(emptySseRun.response.response.error.error.status).toBe(200);
          expect(emptySseRun.response.response.error.error.contentType).toBe('text/event-stream');
          expect(emptySseRun.response.response.error.error.bodySnippet).toBe('<empty>');
          expect(getHeader(emptySseRun.response.response.error.error.headers ?? [], 'x-empty-trace')).toBe('empty-sse');
        }
      }
    }

    // 2. Unexpected 200 SSE on scalar-only op -> discards SSE stream and returns transport OperationError wrapping UpstreamContractError + real 2xx head
    let sseCancelled = false;
    const scalarCaptureEvents: string[] = [];
    const scalarSseRun = await runPipeline(
      defaultPipelines.openaiEmbeddings,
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
            { status: 200, headers: { 'content-type': 'text/event-stream', 'x-scalar-sse': 's-1' } },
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

    expect(scalarSseRun.response.response.ok).toBe(false);
    if (!scalarSseRun.response.response.ok) {
      expect(scalarSseRun.response.response.error.kind).toBe('transport');
      if (scalarSseRun.response.response.error.kind === 'transport') {
        expect(scalarSseRun.response.response.error.head?.status).toBe(200);
        expect(getHeader(scalarSseRun.response.response.error.head?.headers ?? [], 'x-scalar-sse')).toBe('s-1');
        expect(scalarSseRun.response.response.error.error).toBeInstanceOf(UpstreamContractError);
        if (scalarSseRun.response.response.error.error instanceof UpstreamContractError) {
          expect(scalarSseRun.response.response.error.error.status).toBe(200);
          expect(scalarSseRun.response.response.error.error.contentType).toBe('text/event-stream');
          expect(scalarSseRun.response.response.error.error.bodySnippet).toBe('<event-stream>');
          expect(getHeader(scalarSseRun.response.response.error.error.headers ?? [], 'x-scalar-sse')).toBe('s-1');
        }
      }
    }
    expect(sseCancelled).toBe(true);
    expect(scalarCaptureEvents).toEqual(['response:200', 'cancel']);

    // 3. Unexpected 200 non-SSE on stream-only op -> returns transport OperationError wrapping UpstreamContractError with bounded body snippet + real 2xx head
    const streamHtmlRun = await runPipeline(
      defaultPipelines.openaiChatCompletions,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(`<html>${'E'.repeat(2048)}</html>`, {
            status: 200,
            headers: { 'content-type': 'text/html', 'x-stream-html': 'h-1' },
          }),
        },
      }),
    );

    expect(streamHtmlRun.response.response.ok).toBe(false);
    if (!streamHtmlRun.response.response.ok) {
      expect(streamHtmlRun.response.response.error.kind).toBe('transport');
      if (streamHtmlRun.response.response.error.kind === 'transport') {
        expect(streamHtmlRun.response.response.error.head?.status).toBe(200);
        expect(getHeader(streamHtmlRun.response.response.error.head?.headers ?? [], 'x-stream-html')).toBe('h-1');
        expect(streamHtmlRun.response.response.error.error).toBeInstanceOf(UpstreamContractError);
        if (streamHtmlRun.response.response.error.error instanceof UpstreamContractError) {
          expect(streamHtmlRun.response.response.error.error.status).toBe(200);
          expect(streamHtmlRun.response.response.error.error.contentType).toBe('text/html');
          expect(streamHtmlRun.response.response.error.error.bodySnippet.startsWith('<html>EEEE')).toBe(true);
          expect(streamHtmlRun.response.response.error.error.bodySnippet.endsWith('...[truncated]')).toBe(true);
          expect(streamHtmlRun.response.response.error.error.bodySnippet.length).toBe(1024 + '...[truncated]'.length);
          expect(getHeader(streamHtmlRun.response.response.error.error.headers ?? [], 'x-stream-html')).toBe('h-1');
        }
      }
    }

    // 200 JSON on stream-only openaiResponses also returns transport OperationError wrapping UpstreamContractError.
    const responsesJsonRun = await runPipeline(
      defaultPipelines.openaiResponses,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [] },
        action: 'generate',
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(JSON.stringify({ id: 'resp-json', output: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-responses-json': 'r-1' },
          }),
        },
      }),
    );
    expect(responsesJsonRun.response.response.ok).toBe(false);
    if (!responsesJsonRun.response.response.ok) {
      expect(responsesJsonRun.response.response.error.kind).toBe('transport');
      if (responsesJsonRun.response.response.error.kind === 'transport') {
        expect(responsesJsonRun.response.response.error.head?.status).toBe(200);
        expect(getHeader(responsesJsonRun.response.response.error.head?.headers ?? [], 'x-responses-json')).toBe('r-1');
        expect(responsesJsonRun.response.response.error.error).toBeInstanceOf(UpstreamContractError);
      }
    }
  });

  test('propagates E1, E2, and E3 transport and abort failures across all three stages', async () => {
    const rerankPipeline = defaultPipelines.rerank;

    // E1: post-dial failover transport error -> response carries transport error without head; dialStartedAt present
    const failoverError = new HttpTransportError(new Error('ECONNREFUSED'));
    const e1TransportRun = await runPipeline(
      rerankPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ rerankTarget: { protocol: 'cohere-v2' } }),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw failoverError; },
        },
      }),
    );
    expect(typeof e1TransportRun.response['outbound.dialStartedAt']).toBe('number');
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
        model: stubUpstreamModel({ rerankTarget: { protocol: 'cohere-v2' } }),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw configError; },
        },
      }),
    )).rejects.toBe(configError);

    // E1: pre-dial abort -> returns value (never throws), response aborted, no dialStartedAt
    const preAbortController = new AbortController();
    const preAbortReason = new Error('caller cancelled');
    preAbortController.abort(preAbortReason);
    const e1AbortRun = await runPipeline(
      rerankPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ rerankTarget: { protocol: 'cohere-v2' } }),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => { throw new Error('must not dial'); },
        },
      }),
      { signal: preAbortController.signal },
    );
    expect('outbound.dialStartedAt' in e1AbortRun.response).toBe(false);
    expect(e1AbortRun.response.response).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: preAbortReason },
    });

    // E2: post-200 mid-body transport drop preserves response head on transport error; mid-body abort returns aborted
    const audioPipeline = defaultPipelines.openaiAudioTranscriptions;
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
    expect(e2TransportRun.response.response.ok).toBe(false);
    if (!e2TransportRun.response.response.ok) {
      expect(e2TransportRun.response.response.error.kind).toBe('transport');
      if (e2TransportRun.response.response.error.kind === 'transport') {
        expect(e2TransportRun.response.response.error.head?.status).toBe(200);
        expect(getHeader(e2TransportRun.response.response.error.head?.headers ?? [], 'x-request-id')).toBe('audio-req-123');
        expect(e2TransportRun.response.response.error.error).toBe(midBodyDrop);
      }
    }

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
    expect(typeof e2AbortRun.response['outbound.dialStartedAt']).toBe('number');
    expect(e2AbortRun.response.response).toEqual({
      ok: false,
      error: { kind: 'aborted', reason: e2AbortReason },
    });

    // E3: SSE mid-stream abort, mid-stream socket reset, and O(1) unopened disposal through decoded stream
    const chatPipeline = defaultPipelines.openaiChatCompletions;

    const e3AbortController = new AbortController();
    const e3AbortReason = new Error('client hung up mid-sse');
    const e3AbortItems: Result<unknown, OperationStreamError>[] = [];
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
          for await (const item of host.open(res.response.value.body)) {
            e3AbortItems.push(item);
          }
        },
      },
    );
    expect(e3AbortItems).toHaveLength(2);
    expect(e3AbortItems[0]?.ok).toBe(true);
    expect(e3AbortItems[1]).toEqual({ ok: false, error: { kind: 'aborted', reason: e3AbortReason } });

    const e3ResetError = new Error('socket reset mid-stream');
    const e3ResetItems: Result<unknown, OperationStreamError>[] = [];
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
          for await (const item of host.open(res.response.value.body)) {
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

    // Unopened decoded stream cancellation via call cancel propagates through moved stream custody to cancel socket without pulling a byte.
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

  test('default native OpenAI Responses compact decode does not load LazyText payloads or touch fileStore', async () => {
    const lazyText = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'compact-never-read',
        encoding: 'utf8',
        rawByteLength: 4,
        textByteLength: 4,
        jsonEscapedByteLength: 4,
      },
    }]);
    const getSpy = vi.fn(async (_key: string) => null);
    const getStreamSpy = vi.fn(async (_key: string) => null);
    const fileStore: LazyTextBlobStore = { get: getSpy, getStream: getStreamSpy };
    const compactBody = JSON.stringify({
      id: 'resp_cmp_1',
      object: 'response.compaction',
      created_at: 1_700_000_000,
      output: [{ type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque' }],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    });

    for (const services of [
      stubUpstreamServices({
        fileStore,
        http: {
          fetcher: () => async () => new Response(compactBody, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(compactBody, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        },
      }),
    ]) {
      const events: unknown[] = [];
      await runPipeline(
        defaultPipelines.openaiResponses,
        {
          upstream: stubUpstreamSnapshot(),
          model: stubUpstreamModel(),
          action: 'compact',
          payload: {
            input: [{ type: 'message', role: 'user', content: lazyText }],
          },
        },
        services,
        {
          onResponse: async (res, host) => {
            expect(res.response.ok).toBe(true);
            if (!res.response.ok) return;
            for await (const item of host.open(res.response.value.body)) {
              if (item.ok) events.push(item.value);
            }
          },
        },
      );
      expect(events.some(event => (event as { type?: string }).type === 'response.completed')).toBe(true);
    }

    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(getStreamSpy).toHaveBeenCalledTimes(0);
  });

  test('streams non-SSE 2xx bodies directly via rawStream without buffering and stops reading oversized non-SSE 2xx error bodies early', async () => {
    // 1. `rawStream` receives the raw `Stream<Uint8Array>` incrementally without buffering the whole body first.
    let pulledChunks = 0;
    const rawStreamPipeline = compose({
      name: 'test:raw-stream-decode',
      spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
      request: UPSTREAM_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [
        createPrepareStage('geminiGenerateContent'),
        createDecodeProtocolResponseStage('geminiGenerateContent', {
          rawStream: ({ scope, body }) => {
            if (body === null) return ok(createStream(scope, () => (async function* () {})()));
            const stream = createStream(scope, producer => (async function* () {
              const reader = producer.open(body);
              try {
                for await (const item of reader) {
                  if (!item.ok) {
                    yield err<OperationStreamError>({ kind: 'transport', error: item.error });
                    return;
                  }
                  const text = new TextDecoder().decode(item.value);
                  yield ok({
                    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
                  });
                }
              } finally {
                reader.discard();
              }
            })(), { moveResources: [body] });
            return ok(stream);
          },
        }),
        sendHttpStage,
      ],
    });

    const receivedTexts: string[] = [];
    await runPipeline(
      rawStreamPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              pull(ctrl) {
                pulledChunks += 1;
                if (pulledChunks === 1) ctrl.enqueue(textEncoder.encode('chunk-1'));
                else if (pulledChunks === 2) ctrl.enqueue(textEncoder.encode('chunk-2'));
                else ctrl.close();
              },
            }, { highWaterMark: 0 }),
            { status: 200, headers: { 'content-type': 'application/octet-stream' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          // Stream returned before reading all chunks (lazy incremental streaming).
          expect(pulledChunks).toBe(0);
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok && 'candidates' in item.value) {
              const part = item.value.candidates?.[0]?.content?.parts?.[0];
              if (part && 'text' in part && typeof part.text === 'string') {
                receivedTexts.push(part.text);
              }
            }
          }
        },
      },
    );
    expect(receivedTexts).toEqual(['chunk-1', 'chunk-2']);

    // 2. Unexpected oversized non-SSE 2xx page on SSE-only op truncates snippet without buffering entire body.
    let hugePulls = 0;
    let hugeCancelled = false;
    const hugeNonSseRun = await runPipeline(
      defaultPipelines.openaiChatCompletions,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            new ReadableStream<Uint8Array>({
              pull(ctrl) {
                hugePulls += 1;
                if (hugePulls <= 100) {
                  ctrl.enqueue(textEncoder.encode('x'.repeat(1024)));
                } else {
                  ctrl.close();
                }
              },
              cancel() {
                hugeCancelled = true;
              },
            }, { highWaterMark: 0 }),
            { status: 200, headers: { 'content-type': 'text/html' } },
          ),
        },
      }),
    );

    expect(hugePulls).toBeLessThan(10);
    expect(hugeCancelled).toBe(true);
    expect(hugeNonSseRun.response.response.ok).toBe(false);
    if (!hugeNonSseRun.response.response.ok && hugeNonSseRun.response.response.error.kind === 'transport') {
      const error = hugeNonSseRun.response.response.error.error;
      expect(error).toBeInstanceOf(UpstreamContractError);
      if (error instanceof UpstreamContractError) {
        expect(error.bodySnippet).toBe(`${'x'.repeat(1024)}...[truncated]`);
      }
    }
  });
});
