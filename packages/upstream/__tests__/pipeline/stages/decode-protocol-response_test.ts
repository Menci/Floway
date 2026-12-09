import { describe, expect, test } from 'vitest';

import {
  UPSTREAM_OP_SLUG,
  type UpstreamOp,
  type UpstreamStreamError,
} from '../../../src/pipeline/ops.ts';
import {
  UPSTREAM_ANTHROPIC_MESSAGES_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamBaseSpace,
  upstreamOpSpace,
  type UpstreamOpBaseRequest,
  type UpstreamPipeline,
  type UpstreamResponse,
  type UpstreamServices,
} from '../../../src/pipeline/space.ts';
import { decodeProtocolResponseStage } from '../../../src/pipeline/stages/decode-protocol-response.ts';
import { createFilterHeadersStage } from '../../../src/pipeline/stages/filter-headers.ts';
import { readHttpResponseStage } from '../../../src/pipeline/stages/read-http-response.ts';
import { sendHttpStage } from '../../../src/pipeline/stages/send-http.ts';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import {
  defineSpace,
  getHeaders,
  isStream,
  required,
  type HttpHeaders,
  type Result,
  type Step,
} from '@floway-dev/pipeline';

const textEncoder = new TextEncoder();

interface TestPipelineOptions<Op extends UpstreamOp> {
  readonly url?: string;
  readonly before?: readonly Step<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices>[];
  readonly onHeaders?: (headers: HttpHeaders) => void;
}

const createBuildStage = (
  op: UpstreamOp,
  options: { readonly url?: string; readonly onHeaders?: (headers: HttpHeaders) => void },
) =>
  upstreamBaseSpace.stage.step({
    name: `test:${UPSTREAM_OP_SLUG[op]}:build-http-request`,
    request: {
      needs: {
        'http.headers': required,
        upstream: required,
        model: required,
      },
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      options.onHeaders?.(req['http.headers']);
      return await scope.next({
        ...req,
        'http.url': options.url ?? `https://api.example.test/${UPSTREAM_OP_SLUG[op]}`,
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': { kind: 'none' },
      });
    },
  });

const buildStandardPipeline = <
  Op extends Exclude<UpstreamOp, 'openaiResponses' | 'anthropicMessages' | 'anthropicMessagesCountTokens'>,
>(
  op: Op,
  options: TestPipelineOptions<Op> = {},
): UpstreamPipeline<Op, UpstreamServices> =>
  defineSpace<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().compose(`test:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      ...(options.before ?? []),
      createBuildStage(op, options),
      decodeProtocolResponseStage(op),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

const buildOpenAIResponsesPipeline = (
  options: TestPipelineOptions<'openaiResponses'> = {},
): UpstreamPipeline<'openaiResponses', UpstreamServices> =>
  upstreamOpSpace('openaiResponses').compose('test:openai-responses', {
    request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      ...(options.before ?? []),
      createBuildStage('openaiResponses', options),
      decodeProtocolResponseStage('openaiResponses'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

const buildAnthropicMessagesPipeline = (
  options: TestPipelineOptions<'anthropicMessages'> = {},
): UpstreamPipeline<'anthropicMessages', UpstreamServices> =>
  upstreamOpSpace('anthropicMessages').compose('test:anthropic-messages', {
    request: UPSTREAM_ANTHROPIC_MESSAGES_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      ...(options.before ?? []),
      createBuildStage('anthropicMessages', options),
      decodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

describe('decode-protocol-response, read-http-response, filter-headers, and send-http', () => {
  test('maps pre-header transport failures to http.head: null and 502 upstream ProtocolError', async () => {
    const pipeline = buildStandardPipeline('rerank');

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          throw new Error('ECONNREFUSED');
        },
      },
    });

    const { response, background } = await runPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      services,
    );

    expect(response['http.head']).toBeNull();
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.source).toBe('upstream');
      expect(response.response.error.status).toBe(502);
      expect(response.response.error.body).toMatchObject({ kind: 'text' });
      if (response.response.error.body.kind === 'text') {
        expect(response.response.error.body.text).toContain('ECONNREFUSED');
      }
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('preserves already-received HttpResponseHead on post-header body abort with local error source', async () => {
    const controller = new AbortController();
    const pipeline = buildStandardPipeline('rerank');

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          let pulled = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              pulled += 1;
              if (pulled === 1) {
                ctrl.enqueue(textEncoder.encode('partial-'));
                queueMicrotask(() => controller.abort(new Error('client disconnected')));
              }
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'x-request-id': 'req-post-header' },
          });
        },
      },
    });

    const { response, background } = await runPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      services,
      { signal: controller.signal },
    );

    expect(response['http.head']).not.toBeNull();
    expect(response['http.head']!.status).toBe(200);
    expect(getHeaders(response['http.head']!.headers, 'x-request-id')).toEqual(['req-post-header']);
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.source).toBe('local');
      expect(response.response.error.body).toEqual({ kind: 'text', text: 'client disconnected' });
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('truncates oversized non-SSE bodies into a 1024-char diagnostic snippet and discards unexpected SSE on scalar ops cleanly', async () => {
    const chatPipeline = buildStandardPipeline('openaiChatCompletions');

    const htmlServices = stubUpstreamServices({
      http: {
        fetcher: () => async () => new Response(`<html><body>${'E'.repeat(20_000)}</body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
      },
    });

    const { response, background } = await runPipeline(
      chatPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      htmlServices,
    );

    expect(response['http.head']?.status).toBe(200);
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.source).toBe('upstream');
      expect(response.response.error.status).toBe(502);
      expect(response.response.error.body.kind).toBe('text');
      if (response.response.error.body.kind === 'text') {
        expect(response.response.error.body.text).toContain('text/html');
        expect(response.response.error.body.text).toContain('<html><body>EEEE');
        expect(response.response.error.body.text).toContain('...[truncated]');
      }
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);

    let scalarSseCancelled = false;
    const embeddingsPipeline = buildStandardPipeline('openaiEmbeddings');
    const sseServices = stubUpstreamServices({
      http: {
        fetcher: () => async () => new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              scalarSseCancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      },
    });

    const scalarRun = await runPipeline(
      embeddingsPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: 'hi' },
      },
      sseServices,
    );
    expect(scalarRun.response.response.ok).toBe(false);
    expect(scalarSseCancelled).toBe(true);
    expect(scalarRun.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('completes stream immediately on [DONE] and message_stop while HTTP body stays open, discarding remaining stream with zero custody leak', async () => {
    let chatCancelled = false;
    const chatPipeline = buildStandardPipeline('openaiChatCompletions');

    const chatServices = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          let sent = false;
          const stream = new ReadableStream<Uint8Array>({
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
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          });
        },
      },
    });

    const chatEvents: unknown[] = [];
    const chatRun = await runPipeline(
      chatPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      chatServices,
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            expect(item.ok).toBe(true);
            if (item.ok) chatEvents.push(item.value);
          }
        },
      },
    );

    expect(chatEvents).toHaveLength(1);
    expect(chatCancelled).toBe(true);
    expect(chatRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    let anthropicCancelled = false;
    const anthropicPipeline = buildAnthropicMessagesPipeline();

    const anthropicServices = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          let sent = false;
          const stream = new ReadableStream<Uint8Array>({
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
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      },
    });

    const anthropicEvents: string[] = [];
    const anthropicRun = await runPipeline(
      anthropicPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      },
      anthropicServices,
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            expect(item.ok).toBe(true);
            if (item.ok) anthropicEvents.push(item.value.type);
          }
        },
      },
    );

    expect(anthropicEvents).toEqual(['ping', 'message_stop']);
    expect(anthropicCancelled).toBe(true);
    expect(anthropicRun.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('delivers local parse Err during an Ok chunk and cleans up reader on exit', async () => {
    const pipeline = buildStandardPipeline('openaiChatCompletions');

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => new Response('data: {not-valid-json\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      },
    });

    const items: Result<unknown, UpstreamStreamError>[] = [];
    const { background } = await runPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      services,
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            items.push(item);
          }
        },
      },
    );

    expect(items).toHaveLength(1);
    expect(items[0]?.ok).toBe(false);
    if (items[0] && !items[0].ok) expect(items[0].error.kind).toBe('parse');
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('createFilterHeadersStage filters http.headers using exact names and regex patterns', async () => {
    let seenHeadersFiltered: HttpHeaders = [];
    const filteredPipeline = buildStandardPipeline('openaiEmbeddings', {
      before: [createFilterHeadersStage(['x-allowed', /^x-custom-/])],
      onHeaders: headers => {
        seenHeadersFiltered = headers;
      },
    });

    const jsonOkServices = stubUpstreamServices({
      http: {
        fetcher: () => async () => new Response('{"data":[]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      },
    });

    const filteredRun = await runPipeline(
      filteredPipeline,
      {
        'http.headers': [
          ['X-Allowed', 'yes'],
          ['X-Custom-Trace', 'trace-1'],
          ['X-Blocked', 'no'],
        ],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'base-model' }),
        payload: { input: 'hi' },
      },
      jsonOkServices,
    );

    expect(seenHeadersFiltered).toEqual([
      ['X-Allowed', 'yes'],
      ['X-Custom-Trace', 'trace-1'],
    ]);
    expect(filteredRun.response.response).toEqual({ ok: true, value: { data: [] } });
  });

  test('consumer breaking out of for-await immediately on terminal Err drains cleanly with zero custody leak', async () => {
    let readerCancelled = false;
    const pipeline = buildStandardPipeline('openaiChatCompletions');

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          let sent = false;
          const stream = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              if (!sent) {
                sent = true;
                ctrl.enqueue(textEncoder.encode('data: {malformed\n\n'));
              }
            },
            cancel() {
              readerCancelled = true;
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      },
    });

    let observedErrorKind = '';
    const { background } = await runPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      services,
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            if (!item.ok) {
              observedErrorKind = item.error.kind;
              break;
            }
          }
        },
      },
    );

    expect(observedErrorKind).toBe('parse');
    expect(readerCancelled).toBe(true);
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('propagates mid-stream sendHttpStage transport Err cleanly through stream decoding', async () => {
    const pipeline = buildStandardPipeline('openaiChatCompletions');

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          let pulls = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              pulls += 1;
              if (pulls === 1) {
                ctrl.enqueue(textEncoder.encode(
                  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"part"}}]}\n\n',
                ));
                return;
              }
              ctrl.error(new Error('socket reset mid-stream'));
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      },
    });

    const items: Result<unknown, UpstreamStreamError>[] = [];
    const { background } = await runPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      services,
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
            items.push(item);
          }
        },
      },
    );

    expect(items).toHaveLength(2);
    expect(items[0]?.ok).toBe(true);
    expect(items[1]?.ok).toBe(false);
    if (items[1] && !items[1].ok) {
      expect(items[1].error.kind).toBe('transport');
      if (items[1].error.kind === 'transport') {
        expect(items[1].error.error.kind).toBe('transport');
        if (items[1].error.error.kind === 'transport') {
          expect(items[1].error.error.message).toContain('socket reset mid-stream');
        }
      }
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('stream-or-json mode selects stream for SSE and JSON for non-SSE responses', async () => {
    const pipeline = buildStandardPipeline('openaiCompletions');

    const jsonRun = await runPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { prompt: 'hi' },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            JSON.stringify({ id: 'cmpl-1', object: 'text_completion', created: 1, model: 'm', choices: [{ index: 0, text: 'hello', finish_reason: 'stop' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        },
      }),
    );
    expect(jsonRun.response.response.ok).toBe(true);
    if (jsonRun.response.response.ok) {
      expect(isStream(jsonRun.response.response.value)).toBe(false);
    }

    const streamTexts: string[] = [];
    await runPipeline(
      pipeline,
      {
        'http.headers': [],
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
          expect(res.response.ok).toBe(true);
          if (!res.response.ok || !isStream(res.response.value)) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok && 'choices' in item.value) streamTexts.push(item.value.choices[0]?.text ?? '');
          }
        },
      },
    );
    expect(streamTexts).toEqual(['streamed']);
  });

  test('openaiResponses decodes both SSE stream (generate) and JSON scalar (compact)', async () => {
    const pipeline = buildOpenAIResponsesPipeline();

    const streamEventTypes: string[] = [];
    const generateRun = await runPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        action: 'generate',
        payload: {
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
        },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            'event: response.created\n'
            + 'data: {"type":"response.created","sequence_number":0,"response":{"id":"resp-1","object":"response","created_at":1,"status":"in_progress","model":"gpt-5","output":[]}}\n\n'
            + 'event: response.output_text.delta\n'
            + 'data: {"type":"response.output_text.delta","sequence_number":1,"item_id":"msg-1","output_index":0,"content_index":0,"delta":"hello"}\n\n'
            + 'event: response.completed\n'
            + 'data: {"type":"response.completed","sequence_number":2,"response":{"id":"resp-1","object":"response","created_at":1,"status":"completed","model":"gpt-5","output":[]}}\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          expect(isStream(res.response.value)).toBe(true);
          if (!isStream(res.response.value)) return;
          for await (const item of host.open(res.response.value)) {
            expect(item.ok).toBe(true);
            if (item.ok) streamEventTypes.push(item.value.type);
          }
        },
      },
    );
    expect(streamEventTypes).toEqual([
      'response.created',
      'response.output_text.delta',
      'response.completed',
    ]);
    expect(generateRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    const compactionBody = {
      id: 'cmp-1',
      object: 'response.compaction',
      created_at: 1,
      output: [{ type: 'compaction', id: 'c-1', encrypted_content: 'enc-blob' }],
    };
    const compactRun = await runPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        action: 'compact',
        payload: {
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
        },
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
    expect(compactRun.response.response.ok).toBe(true);
    if (compactRun.response.response.ok) {
      expect(isStream(compactRun.response.response.value)).toBe(false);
      expect(compactRun.response.response.value).toEqual(compactionBody);
    }
    expect(compactRun.background.every(item => item.status === 'fulfilled')).toBe(true);
  });
});
