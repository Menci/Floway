import { describe, expect, test } from 'vitest';

import { parseJsonScalarBody } from '../../../src/http/body.ts';
import {
  jsonUpstreamError,
  responseHeadOf,
  UpstreamContractError,
  withUsageModelKey,
  type HttpExchangeCapture,
  type HttpResponseHead,
} from '../../../src/http/types.ts';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamOp,
  type UpstreamStreamError,
} from '../../../src/pipeline/ops.ts';
import {
  toUpstreamSnapshot,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamBaseSpace,
  upstreamOpSpace,
  type UpstreamOpBaseRequest,
  type UpstreamPipelineMap,
  type UpstreamResponse,
  type UpstreamServices,
} from '../../../src/pipeline/space.ts';
import {
  createSendHttpStage,
  type SendHttpStageOptions,
} from '../../../src/pipeline/stages/send-http.ts';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import { HTTP_TRANSPORT_FAILURE, HttpTransportError } from '@floway-dev/http';
import {
  defineSpace,
  getHeader,
  getHeaders,
  isStream,
  required,
  setHeader,
  type Result,
} from '@floway-dev/pipeline';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => await scope.next({
      ...req,
      'http.url': `https://api.example.test/${UPSTREAM_OP_SLUG[op]}`,
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': { kind: 'none' },
    }),
  });

const buildClosedPipeline = <
  Op extends Exclude<UpstreamOp, 'anthropicMessages' | 'anthropicMessagesCountTokens'>,
>(
  op: Op,
  options?: SendHttpStageOptions<Op>,
) =>
  defineSpace<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().compose(`test:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createPrepareStage(op),
      createSendHttpStage(op, options),
    ],
  });

describe('createSendHttpStage', () => {
  test('composes closed-header and open-header pipelines contravariantly into UpstreamPipelineMap with zero casts', () => {
    const pipelines = {
      openaiChatCompletions: upstreamOpSpace('openaiChatCompletions').compose('test:open-chat', {
        request: UPSTREAM_OPEN_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('openaiChatCompletions'),
          createSendHttpStage('openaiChatCompletions'),
        ],
      }),
      openaiResponses: upstreamOpSpace('openaiResponses').compose('test:closed-responses', {
        request: UPSTREAM_CLOSED_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('openaiResponses'),
          createSendHttpStage('openaiResponses'),
        ],
      }),
      openaiResponsesCompact: upstreamOpSpace('openaiResponsesCompact').compose('test:closed-compact', {
        request: UPSTREAM_CLOSED_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('openaiResponsesCompact'),
          createSendHttpStage('openaiResponsesCompact'),
        ],
      }),
      anthropicMessages: upstreamOpSpace('anthropicMessages').compose('test:closed-anthropic', {
        request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('anthropicMessages'),
          createSendHttpStage('anthropicMessages'),
        ],
      }),
      anthropicMessagesCountTokens: upstreamOpSpace('anthropicMessagesCountTokens').compose('test:open-anthropic-count', {
        request: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
        response: UPSTREAM_PIPELINE_RESPONSE,
        stages: [
          createPrepareStage('anthropicMessagesCountTokens'),
          createSendHttpStage('anthropicMessagesCountTokens'),
        ],
      }),
    } satisfies UpstreamPipelineMap;

    expect(Object.keys(pipelines)).toHaveLength(5);
  });

  test('passes through non-2xx HTTP responses as raw Uint8Array bytes with exact multi-line headers', async () => {
    const pipeline = buildClosedPipeline('openaiEmbeddings');
    const rawErrorBytes = new Uint8Array([0xff, 0xfe, 0x00, 0x7b, 0x7d]);

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => {
          const headers = new Headers();
          headers.set('content-type', 'application/octet-stream');
          headers.append('set-cookie', 'k1=v1');
          headers.append('set-cookie', 'k2=v2');
          headers.set('retry-after', '30');
          return new Response(rawErrorBytes, { status: 429, headers });
        },
      },
    });

    const { response } = await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: 'hello' },
      },
      services,
    );

    expect(typeof response['http.dialStartedAt']).toBe('number');
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.kind).toBe('http');
      if (response.response.error.kind === 'http') {
        expect(response.response.error.head.status).toBe(429);
        expect(getHeaders(response.response.error.head.headers, 'set-cookie')).toEqual(['k1=v1', 'k2=v2']);
        expect(getHeader(response.response.error.head.headers, 'retry-after')).toBe('30');
        expect(response.response.error.body).toEqual(rawErrorBytes);
      }
    }
    expect(responseHeadOf(response.response)?.status).toBe(429);
  });

  test('returns transport err on failover transport errors and rethrows non-failover errors and aborts', async () => {
    const pipeline = buildClosedPipeline('rerank');

    const failoverError = new HttpTransportError(new Error('ECONNREFUSED'));
    const failoverRun = await runPipeline(
      pipeline,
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

    expect(typeof failoverRun.response['http.dialStartedAt']).toBe('number');
    expect(failoverRun.response.response.ok).toBe(false);
    if (!failoverRun.response.response.ok) {
      expect(failoverRun.response.response.error).toEqual({ kind: 'transport', error: failoverError });
    }
    expect(responseHeadOf(failoverRun.response.response)).toBeNull();

    const configError = new NonFailoverConfigError('bad proxy config');
    await expect(runPipeline(
      pipeline,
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

    const abortController = new AbortController();
    const abortReason = new Error('caller cancelled');
    abortController.abort(abortReason);
    await expect(runPipeline(
      pipeline,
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
      { signal: abortController.signal },
    )).rejects.toBe(abortReason);
  });

  test('throws UpstreamContractError with bounded snippet on 2xx non-SSE for streaming ops and cancels remaining body', async () => {
    const pipeline = buildClosedPipeline('openaiChatCompletions');
    let pulls = 0;
    let bodyCancelled = false;
    const captureEvents: string[] = [];

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => new Response(
          new ReadableStream<Uint8Array>({
            pull(ctrl) {
              pulls += 1;
              ctrl.enqueue(textEncoder.encode(`<html>${'E'.repeat(2048)}`));
            },
            cancel() {
              bodyCancelled = true;
            },
          }, { highWaterMark: 0 }),
          { status: 200, headers: { 'content-type': 'text/html' } },
        ),
        capture: (): HttpExchangeCapture => ({
          recordResponse: head => { captureEvents.push(`response:${head.status}`); },
          recordChunk: () => { captureEvents.push('chunk'); },
          finish: () => { captureEvents.push('finish'); },
          cancel: () => { captureEvents.push('cancel'); },
          fail: () => { captureEvents.push('fail'); },
        }),
      },
    });

    let caught: unknown;
    try {
      await runPipeline(
        pipeline,
        {
          upstream: stubUpstreamSnapshot(),
          model: stubUpstreamModel(),
          payload: { messages: [{ role: 'user', content: 'hi' }] },
        },
        services,
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(UpstreamContractError);
    if (caught instanceof UpstreamContractError) {
      expect(caught.status).toBe(200);
      expect(caught.contentType).toBe('text/html');
      expect(caught.bodySnippet.startsWith('<html>EEEE')).toBe(true);
      expect(caught.bodySnippet.endsWith('...[truncated]')).toBe(true);
      expect(caught.bodySnippet.length).toBe(1024 + '...[truncated]'.length);
    }
    expect(pulls).toBe(2);
    expect(bodyCancelled).toBe(true);
    expect(captureEvents).toEqual(['response:200', 'cancel']);
  });

  test('throws UpstreamContractError and cancels stream on 2xx text/event-stream for scalar ops', async () => {
    const pipeline = buildClosedPipeline('openaiEmbeddings');
    let sseCancelled = false;
    const captureEvents: string[] = [];

    const services = stubUpstreamServices({
      http: {
        fetcher: () => async () => new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              sseCancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
        capture: (): HttpExchangeCapture => ({
          recordResponse: head => { captureEvents.push(`response:${head.status}`); },
          recordChunk: () => { captureEvents.push('chunk'); },
          finish: () => { captureEvents.push('finish'); },
          cancel: () => { captureEvents.push('cancel'); },
          fail: () => { captureEvents.push('fail'); },
        }),
      },
    });

    await expect(runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: 'hello' },
      },
      services,
    )).rejects.toBeInstanceOf(UpstreamContractError);

    expect(sseCancelled).toBe(true);
    expect(captureEvents).toEqual(['response:200', 'cancel']);
  });

  test('splits openaiResponses (stream-only) and openaiResponsesCompact (scalar-only) and supports custom scalar decoder', async () => {
    const responsesPipeline = buildClosedPipeline('openaiResponses');
    const compactPipeline = buildClosedPipeline('openaiResponsesCompact');

    // 200 JSON on openaiResponses must throw UpstreamContractError rather than misdecoding.
    await expect(runPipeline(
      responsesPipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            JSON.stringify({ id: 'resp-json', output: [] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        },
      }),
    )).rejects.toBeInstanceOf(UpstreamContractError);

    const streamEventTypes: string[] = [];
    const responsesRun = await runPipeline(
      responsesPipeline,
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
          for await (const item of host.open(res.response.value.value)) {
            if (item.ok) streamEventTypes.push(item.value.type);
          }
        },
      },
    );
    expect(streamEventTypes).toEqual(['response.created', 'response.in_progress', 'response.completed']);
    expect(responsesRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    const compactionBody = {
      id: 'cmp-1',
      object: 'response.compaction' as const,
      created_at: 1,
      output: [{ type: 'compaction' as const, id: 'c-1', encrypted_content: 'enc-blob' }],
    };
    const compactRun = await runPipeline(
      compactPipeline,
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
    expect(compactRun.response.response.ok).toBe(true);
    if (compactRun.response.response.ok) {
      expect(compactRun.response.response.value.value).toEqual(compactionBody);
    }

    // Custom scalar decoder override on openaiResponsesCompact.
    const customCompactPipeline = buildClosedPipeline('openaiResponsesCompact', {
      scalar: (bytes, { head }) => {
        const parsed = parseJsonScalarBody<{ readonly id: string }>(bytes, head);
        return {
          id: `reshaped-${parsed.id}`,
          object: 'response.compaction',
          created_at: 42,
          output: [],
        };
      },
    });
    const reshapedRun = await runPipeline(
      customCompactPipeline,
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
      expect(reshapedRun.response.response.value.value.id).toBe('reshaped-raw-9');
    }
  });

  test('dispatches dual-mode ops from actual response content-type and decoder support regardless of payload stream flag', async () => {
    // 1. openaiCompletions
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
    expect(cmplScalar.response.response.ok && !isStream(cmplScalar.response.response.value.value)).toBe(true);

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
          if (!res.response.ok || !isStream(res.response.value.value)) return;
          for await (const item of host.open(res.response.value.value)) {
            if (item.ok && 'choices' in item.value) cmplTexts.push(item.value.choices[0]?.text ?? '');
          }
        },
      },
    );
    expect(cmplTexts).toEqual(['streamed']);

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
    expect(imgGenScalar.response.response.ok && !isStream(imgGenScalar.response.response.value.value)).toBe(true);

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
          if (!res.response.ok || !isStream(res.response.value.value)) return;
          for await (const item of host.open(res.response.value.value)) {
            if (item.ok && typeof item.value.event.type === 'string') imgGenEvents.push(item.value.event.type);
          }
        },
      },
    );
    expect(imgGenEvents).toEqual(['image_generation.completed']);

    // 3. openaiImagesEdits (both boolean `true` and string `'true'`)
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
    expect(imgEditScalar.response.response.ok && !isStream(imgEditScalar.response.response.value.value)).toBe(true);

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
            if (!res.response.ok || !isStream(res.response.value.value)) return;
            for await (const item of host.open(res.response.value.value)) {
              if (item.ok && typeof item.value.event.type === 'string') editEvents.push(item.value.event.type);
            }
          },
        },
      );
      expect(editEvents).toEqual(['image_edit.completed']);
    }

    // 4. openaiAudioTranscriptions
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
    expect(audioScalar.response.response.ok).toBe(true);
    if (audioScalar.response.response.ok) {
      expect(audioScalar.response.response.value.value).toEqual({ kind: 'text', text: 'transcribed hello' });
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
          if (!res.response.ok || !isStream(res.response.value.value)) return;
          for await (const item of host.open(res.response.value.value)) {
            if (item.ok) audioEvents.push(item.value.event.type);
          }
        },
      },
    );
    expect(audioEvents).toEqual(['transcript.text.done']);

    // Dual-mode dispatch follows the actual upstream response media type even
    // when it differs from payload.stream (e.g., upstream returns JSON to a
    // stream: true completion request or SSE to a payload without stream).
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
    expect(
      jsonForStreamingPayload.response.response.ok
      && !isStream(jsonForStreamingPayload.response.response.value.value),
    ).toBe(true);
  });

  test('applies normalizeHead hook before SSE content-type validation and returns normalized head', async () => {
    const pipeline = buildClosedPipeline('openaiResponses', {
      normalizeHead: (head: HttpResponseHead): HttpResponseHead =>
        getHeader(head.headers, 'content-type') === undefined
          ? { ...head, headers: setHeader(head.headers, 'content-type', 'text/event-stream; charset=utf-8') }
          : head,
    });

    const events: string[] = [];
    let observedContentType: string | undefined;
    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { input: [] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => {
            const response = new Response(
              'event: response.completed\n'
              + 'data: {"type":"response.completed","sequence_number":0,"response":{"id":"r1","object":"response","created_at":1,"status":"completed","model":"m","output":[]}}\n\n',
              { status: 200 },
            );
            response.headers.delete('content-type');
            return response;
          },
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          observedContentType = getHeader(res.response.value.head.headers, 'content-type') as string | undefined;
          for await (const item of host.open(res.response.value.value)) {
            if (item.ok) events.push(item.value.type);
          }
        },
      },
    );

    expect(observedContentType).toBe('text/event-stream; charset=utf-8');
    expect(events).toEqual(['response.created', 'response.in_progress', 'response.completed']);
  });

  test('disposes unopened SSE stream in O(1) by cancelling ReadableStream and capture without pulling a byte', async () => {
    const pipeline = buildClosedPipeline('openaiChatCompletions');
    let pullCount = 0;
    let bodyCancelled = false;
    const captureEvents: string[] = [];

    const { background } = await runPipeline(
      pipeline,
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
                pullCount += 1;
              },
              cancel() {
                bodyCancelled = true;
              },
            }, { highWaterMark: 0 }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
          capture: (): HttpExchangeCapture => ({
            recordResponse: head => { captureEvents.push(`response:${head.status}`); },
            recordChunk: () => { captureEvents.push('chunk'); },
            finish: () => { captureEvents.push('finish'); },
            cancel: reason => { captureEvents.push(reason === undefined ? 'cancel' : 'cancel:reason'); },
            fail: () => { captureEvents.push('fail'); },
          }),
        },
      }),
      {
        onResponse: (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          // Discard immediately without opening.
          host.discard(res.response.value.value);
          expect(bodyCancelled).toBe(true);
        },
      },
    );

    expect(pullCount).toBe(0);
    expect(bodyCancelled).toBe(true);
    expect(captureEvents).toEqual(['response:200', 'cancel']);
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('mid-stream disposeSignal cancels socket cleanly without falsely reporting abort or incomplete error', async () => {
    const pipeline = buildClosedPipeline('openaiChatCompletions');
    let pulls = 0;
    let bodyCancelled = false;
    const captureEvents: string[] = [];

    const { background } = await runPipeline(
      pipeline,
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
                pulls += 1;
                if (pulls === 1) {
                  ctrl.enqueue(textEncoder.encode(
                    'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hello"}}]}\n\n',
                  ));
                }
                // Second pull stays pending until cancelled.
              },
              cancel() {
                bodyCancelled = true;
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
          capture: (): HttpExchangeCapture => ({
            recordResponse: head => { captureEvents.push(`response:${head.status}`); },
            recordChunk: () => { captureEvents.push('chunk'); },
            finish: () => { captureEvents.push('finish'); },
            cancel: reason => { captureEvents.push(reason === undefined ? 'cancel:clean' : 'cancel:reason'); },
            fail: () => { captureEvents.push('fail'); },
          }),
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          const reader = host.open(res.response.value.value);
          const first = await reader.next();
          expect(first.done).toBe(false);
          expect(first.value?.ok).toBe(true);

          // Start a second pull that blocks on the socket, then dispose mid-pull.
          const pendingPull = reader.next();
          await Promise.resolve();
          reader.discard();

          const second = await pendingPull;
          expect(second).toEqual({ done: true, value: undefined });
        },
      },
    );

    expect(bodyCancelled).toBe(true);
    expect(captureEvents).toEqual(['response:200', 'chunk', 'cancel:clean']);
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('propagates mid-stream caller abort and socket reset on SSE streams with distinct errors', async () => {
    const pipeline = buildClosedPipeline('openaiChatCompletions');

    // Caller abort during SSE read -> yields { ok: false, error: { kind: 'aborted', reason } }
    const abortController = new AbortController();
    const abortReason = new Error('client hung up');
    const abortCaptureEvents: string[] = [];
    const abortItems: Result<unknown, UpstreamStreamError>[] = [];
    await runPipeline(
      pipeline,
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
                    queueMicrotask(() => abortController.abort(abortReason));
                  }
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          },
          capture: (): HttpExchangeCapture => ({
            recordResponse: head => { abortCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { abortCaptureEvents.push('chunk'); },
            finish: () => { abortCaptureEvents.push('finish'); },
            cancel: reason => { abortCaptureEvents.push(`cancel:${reason instanceof Error ? reason.message : String(reason)}`); },
            fail: () => { abortCaptureEvents.push('fail'); },
          }),
        },
      }),
      {
        signal: abortController.signal,
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.value)) {
            abortItems.push(item);
          }
        },
      },
    );
    expect(abortItems).toHaveLength(2);
    expect(abortItems[0]?.ok).toBe(true);
    expect(abortItems[1]).toEqual({ ok: false, error: { kind: 'aborted', reason: abortReason } });
    expect(abortCaptureEvents).toEqual(['response:200', 'chunk', 'cancel:client hung up']);

    // Mid-stream socket reset -> yields transport error and fails capture
    const resetCaptureEvents: string[] = [];
    const resetItems: Result<unknown, UpstreamStreamError>[] = [];
    await runPipeline(
      pipeline,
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
                  ctrl.error(new Error('socket reset mid-stream'));
                },
              }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            );
          },
          capture: (): HttpExchangeCapture => ({
            recordResponse: head => { resetCaptureEvents.push(`response:${head.status}`); },
            recordChunk: () => { resetCaptureEvents.push('chunk'); },
            finish: () => { resetCaptureEvents.push('finish'); },
            cancel: () => { resetCaptureEvents.push('cancel'); },
            fail: err => { resetCaptureEvents.push(`fail:${err instanceof Error ? err.message : String(err)}`); },
          }),
        },
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.value)) {
            resetItems.push(item);
          }
        },
      },
    );
    expect(resetItems).toHaveLength(2);
    expect(resetItems[0]?.ok).toBe(true);
    expect(resetItems[1]?.ok).toBe(false);
    if (resetItems[1] && !resetItems[1].ok && resetItems[1].error.kind === 'transport') {
      expect(resetItems[1].error.error.kind).toBe('transport');
      if (resetItems[1].error.error.kind === 'transport') {
        expect(resetItems[1].error.error.message).toContain('socket reset mid-stream');
      }
    }
    expect(resetCaptureEvents).toEqual(['response:200', 'chunk', 'fail:socket reset mid-stream']);
  });

  test('preserves already-received 2xx head on post-2xx scalar mid-body transport drop', async () => {
    const pipeline = buildClosedPipeline('openaiAudioTranscriptions');
    const transportDrop = new Error('connection dropped after 200 headers');

    const { response } = await runPipeline(
      pipeline,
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
                  ctrl.error(transportDrop);
                },
              }),
              { status: 200, headers: { 'x-request-id': 'audio-req-123' } },
            );
          },
        },
      }),
    );

    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.kind).toBe('transport');
      if (response.response.error.kind === 'transport') {
        expect(response.response.error.error).toBe(transportDrop);
        expect(response.response.error.head?.status).toBe(200);
        expect(getHeader(response.response.error.head?.headers ?? [], 'x-request-id')).toBe('audio-req-123');
      }
    }
    const head = responseHeadOf(response.response);
    expect(head?.status).toBe(200);
    expect(getHeader(head?.headers ?? [], 'x-request-id')).toBe('audio-req-123');

    // Post-2xx scalar mid-body abort rethrows the abort error.
    const abortController = new AbortController();
    const abortReason = new Error('client disconnected mid-scalar');
    await expect(runPipeline(
      pipeline,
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
                    queueMicrotask(() => abortController.abort(abortReason));
                  }
                },
              }),
              { status: 200, headers: { 'content-type': 'text/plain' } },
            );
          },
        },
      }),
      { signal: abortController.signal },
    )).rejects.toBe(abortReason);
  });

  test('completes stream immediately on [DONE] and message_stop while HTTP body stays open, cancelling remaining stream', async () => {
    let chatCancelled = false;
    const chatPipeline = buildClosedPipeline('openaiChatCompletions');
    const chatEvents: unknown[] = [];

    const chatRun = await runPipeline(
      chatPipeline,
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
          for await (const item of host.open(res.response.value.value)) {
            if (item.ok) chatEvents.push(item.value);
          }
        },
      },
    );
    expect(chatEvents).toHaveLength(1);
    expect(chatCancelled).toBe(true);
    expect(chatRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    let anthropicCancelled = false;
    const anthropicPipeline = upstreamOpSpace('anthropicMessages').compose('test:anthropic-messages', {
      request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        createPrepareStage('anthropicMessages'),
        createSendHttpStage('anthropicMessages'),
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
          for await (const item of host.open(res.response.value.value)) {
            if (item.ok) anthropicEvents.push(item.value.type);
          }
        },
      },
    );
    expect(anthropicEvents).toEqual(['ping', 'message_stop']);
    expect(anthropicCancelled).toBe(true);
    expect(anthropicRun.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('throws UpstreamContractError on empty, malformed, or non-object JSON scalar responses', async () => {
    const pipeline = buildClosedPipeline('openaiEmbeddings');

    for (const body of ['', '   ', '{broken', '"just-a-string"', '[1, 2, 3]']) {
      await expect(runPipeline(
        pipeline,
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

  test('supports withUsageModelKey, jsonUpstreamError, and toUpstreamSnapshot with version', async () => {
    const snapshot = toUpstreamSnapshot({
      id: 'up-42',
      kind: 'vertex',
      name: 'Vertex',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      config: { project: 'p1' },
      state: { cached: true },
      flagOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [{ id: 'direct_fetch' }],
      modelPrefix: null,
      hue: 180,
      version: 7,
    });
    expect(snapshot).toEqual({
      id: 'up-42',
      kind: 'vertex',
      version: 7,
      config: { project: 'p1' },
      proxyFallbackList: [{ id: 'direct_fetch' }],
    });

    const rejected = jsonUpstreamError('rejected', 400, { error: { message: 'fast mode required' } }, [['x-custom', '1']]);
    expect(rejected.kind).toBe('rejected');
    if (rejected.kind === 'rejected') {
      expect(rejected.head.status).toBe(400);
      expect(getHeader(rejected.head.headers, 'content-type')).toBe('application/json');
      expect(getHeader(rejected.head.headers, 'x-custom')).toBe('1');
      expect(JSON.parse(textDecoder.decode(rejected.body))).toEqual({ error: { message: 'fast mode required' } });
    }

    // Verify withUsageModelKey preserves Stream resource custody across stages.
    const stampedPipeline = upstreamOpSpace('openaiChatCompletions').compose('test:stamped-chat', {
      request: UPSTREAM_CLOSED_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        upstreamOpSpace('openaiChatCompletions').stage.step({
          name: 'test:stamp-usage-key',
          response: {
            needs: { response: required },
            provides: { response: required },
          },
          execute: async (req, scope) => {
            const res = await scope.next(req);
            return { ...res, response: withUsageModelKey(res.response, 'billed-model-key') };
          },
        }),
        createPrepareStage('openaiChatCompletions'),
        createSendHttpStage('openaiChatCompletions'),
      ],
    });

    let observedUsageKey: string | undefined;
    const contents: string[] = [];
    const run = await runPipeline(
      stampedPipeline,
      {
        upstream: snapshot,
        model: stubUpstreamModel(),
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"stamped"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        },
      }),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          observedUsageKey = res.response.value.usageModelKey;
          for await (const item of host.open(res.response.value.value)) {
            if (item.ok && 'choices' in item.value) contents.push(item.value.choices[0]?.delta.content ?? '');
          }
        },
      },
    );

    expect(observedUsageKey).toBe('billed-model-key');
    expect(contents).toEqual(['stamped']);
    expect(run.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('returns post-2xx transport UpstreamContractError carrying head on bodyless 2xx SSE response', async () => {
    const pipeline = buildClosedPipeline('openaiAudioTranscriptions');
    let finishedCapture = false;

    const { response } = await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: {
          entries: [
            { kind: 'field', name: 'stream', value: 'true' },
          ],
        },
      },
      stubUpstreamServices({
        http: {
          fetcher: () => async () => new Response(null, {
            status: 200,
            headers: { 'content-type': 'text/event-stream', 'x-empty-trace': 'empty-sse' },
          }),
          capture: () => ({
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
    expect(response.response.ok).toBe(false);
    if (response.response.ok) return;
    expect(response.response.error.kind).toBe('transport');
    if (response.response.error.kind !== 'transport') return;
    expect(response.response.error.head?.status).toBe(200);
    expect(getHeader(response.response.error.head?.headers ?? [], 'x-empty-trace')).toBe('empty-sse');
    expect(response.response.error.error).toBeInstanceOf(UpstreamContractError);
    if (response.response.error.error instanceof UpstreamContractError) {
      expect(getHeader(response.response.error.error.headers ?? [], 'x-empty-trace')).toBe('empty-sse');
    }
  });
});
