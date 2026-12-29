import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  parseHttpRequestBody,
  servePipelineHttp,
  stripFlowayAuthHeaders,
} from '../../src/hosts/http.ts';
import {
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpResponseValue,
  jsonErrorHttpResponse,
  serializeBufferedHttpResponseBody,
  type GatewayServices,
  type InboundHttpResponse,
  type InboundHttpResponseValue,
  type InboundHttpRequestBody,
} from '../../src/pipelines/common/index.ts';
import { renderOpenAIHostError } from '../../src/pipelines/common/lib/openai-errors.ts';
import { createTestPipelineEnv, makeTestApiKey, makeTestUser } from '../pipelines/common/test-fixtures.ts';
import { resolveClientSettings, type DumpBlobBody } from '@floway-dev/gateway-contracts';
import { DumpAccumulator, type DumpSpillSession, type DumpStore } from '@floway-dev/gateway-dump';
import { createMemoryDumpSpillSession } from '@floway-dev/gateway-dump/testing';
import { initBackgroundSchedulerResolver, initGatewayRuntimeBindingsResolver, type AuthVars } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import { HttpTransportError } from '@floway-dev/http';
import { parseJSONWithRawNumbers } from '@floway-dev/json-shared';
import {
  compile,
  compose,
  createStream,
  defineTerminal,
  err,
  ok,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { initEnv, initExternalResourceFetcher, initRuntimeKind } from '@floway-dev/platform';
import {
  isLazyUploadedFile,
  sseFrame,
  sseRawFrame,
} from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();

const readDumpCapturedBodyText = (body: DumpBlobBody | undefined): string => {
  if (body?.kind !== 'bytes') throw new Error(`expected in-memory captured dump body, got ${body?.kind}`);
  return new TextDecoder().decode(body.bytes);
};

const readDumpCapturedBodyLength = (body: DumpBlobBody | undefined): number =>
  body === undefined ? 0 : body.kind === 'bytes' ? body.bytes.byteLength : body.byteLength;

const mountAuthedTestRoute = (
  handler: (c: Parameters<typeof servePipelineHttp>[0]) => Promise<Response>,
  apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 }),
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  initExternalResourceFetcher(async () => new Response(null, { status: 404 }));
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    c.set('clientSettings', resolveClientSettings({}));
    await next();
  });
  app.all('/v1/test', handler);
  return app;
};

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('servePipelineHttp & DumpAccumulator', () => {
  it('strips Floway auth headers at ingress, serves buffered JSON bodies preserving raw numbers, and omits record.response.upstream on native turns', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
    let observedHeaders: HttpHeaders = [];
    let observedBody: InboundHttpRequestBody | null = null;

    const entry = compile(compose({
      name: 'test:echo',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:echo',
        services: service<GatewayServices>(),
        request: {
          'inbound.http.headers': required<HttpHeaders>(),
          'inbound.http.body': required<InboundHttpRequestBody>(),
        },
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async (req, scope): Promise<InboundHttpResponse> => {
          observedHeaders = req['inbound.http.headers'];
          observedBody = req['inbound.http.body'];
          scope.services.dump?.requestedModel('gpt-test');
          return {
            'inbound.http.response': inboundHttpResponseValue(
              {
                status: 200,
                headers: [['content-type', 'application/json'], ['x-upstream', 'yes']],
              },
              {
                kind: 'json',
                value: parseJSONWithRawNumbers('{"ok":true,"id":9007199254740993}'),
              },
            ),
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, { entry, renderHostError: renderOpenAIHostError }));

    const res = await app.request('http://localhost/v1/test', {
      method: 'POST',
      headers: {
        authorization: 'Bearer secret-key',
        'x-api-key': 'secret-anthropic',
        'x-goog-api-key': 'secret-gemini',
        'x-floway-admin-key': 'secret-admin-key',
        'x-floway-session': 'secret-session',
        'x-custom-pass': 'kept',
        'content-type': 'application/json',
      },
      body: '{"hello":"world"}',
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true,"id":9007199254740993}');
    await Promise.allSettled(bg);

    for (const authHeader of ['authorization', 'x-api-key', 'x-goog-api-key', 'x-floway-admin-key', 'x-floway-session']) {
      expect(observedHeaders.some(([name]) => name.toLowerCase() === authHeader)).toBe(false);
    }
    expect(observedHeaders).toContainEqual(['x-custom-pass', 'kept']);
    expect(observedBody).toEqual({ kind: 'json', value: { hello: 'world' } });

    expect(env.dumpStubs.stored).toHaveLength(1);
    const record = env.dumpStubs.stored[0]!.record;
    expect(record.meta.model).toBe('gpt-test');
    expect(record.meta.targetApi).toBeNull();
    expect(record.response.upstream).toBeUndefined();
    expect(record.capture?.response?.complete).toBe(true);
  });

  it('streams SSE frames through one ReadableStream without teeing and captures exact bytes into dump', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

    const entry = compile(compose({
      name: 'test:stream',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:stream',
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async (_req, scope): Promise<InboundHttpResponse> => {
          const stream = createStream(scope, () => (async function* () {
            yield ok(sseFrame('chunk-1'));
            yield ok(sseRawFrame(''));
            yield ok(sseFrame('chunk-2'));
          })());
          return {
            'inbound.http.response': inboundHttpResponseValue(
              {
                status: 200,
                headers: [['content-type', 'text/event-stream']],
              },
              { kind: 'sse', stream },
            ),
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, { entry, renderHostError: renderOpenAIHostError }));

    const expectedWire = 'data: chunk-1\n\ndata: chunk-2\n\n';
    const res = await app.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(expectedWire);
    await Promise.allSettled(bg);

    expect(env.dumpStubs.stored).toHaveLength(1);
    const stored = env.dumpStubs.stored[0]!.record;
    expect(stored.meta.responseBytes).toBe(expectedWire.length);
    const capturedResponse = stored.capture?.response;
    expect(capturedResponse?.complete).toBe(true);
    expect(capturedResponse?.error).toBeNull();
    expect(readDumpCapturedBodyLength(capturedResponse?.body)).toBe(expectedWire.length);
    expect(readDumpCapturedBodyText(capturedResponse?.body)).toBe(expectedWire);
  });

  it('strips bodies on 204/304 responses and renders pre-header panics via the provided renderHostError', async () => {
    expect(stripFlowayAuthHeaders([['Authorization', 'Bearer x'], ['X-Keep', '1']])).toEqual([['X-Keep', '1']]);

    createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

    const noContentEntry = compile(compose({
      name: 'test:204',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:204',
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async (): Promise<InboundHttpResponse> => ({
          'inbound.http.response': inboundHttpResponseValue(
            { status: 204, headers: [] },
            { kind: 'text', text: 'must-be-stripped' },
          ),
        }),
      })],
    }));

    const app204 = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: noContentEntry,
      renderHostError: renderOpenAIHostError,
    }));
    const res204 = await app204.request('http://localhost/v1/test', { method: 'GET' });
    expect(res204.status).toBe(204);
    expect(await res204.text()).toBe('');

    const panicEntry = compile(compose({
      name: 'test:panic',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:panic',
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async () => {
          throw new Error('pre-header boom');
        },
      })],
    }));

    const openaiPanicApp = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: panicEntry,
      renderHostError: renderOpenAIHostError,
    }));
    const openaiRes = await openaiPanicApp.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(openaiRes.status).toBe(500);
    const openaiJson = await openaiRes.json() as { error: { message: string } };
    expect(openaiJson.error.message).toContain('pre-header boom');

    const transportPanicEntry = compile(compose({
      name: 'test:transport-panic',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:transport-panic',
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async () => {
          throw new HttpTransportError(new Error('upstream connection reset'));
        },
      })],
    }));
    const transportPanicApp = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: transportPanicEntry,
      renderHostError: renderOpenAIHostError,
    }));
    const transportRes = await transportPanicApp.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(transportRes.status).toBe(502);

    const geminiPanicApp = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: panicEntry,
      renderHostError: error => jsonErrorHttpResponse(500, {
        error: { code: 500, message: error.kind === 'panic' ? String(error.error) : error.failure.message },
      }),
    }));
    const geminiRes = await geminiPanicApp.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(geminiRes.status).toBe(500);
    await Promise.allSettled(bg);
  });

  it('terminates cleanly on pre-header client abort without rendering a panic or archiving a panic dump, while a stray AbortError with an active signal panics', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
    const abortController = new AbortController();

    const entry = compile(compose({
      name: 'test:pre-header-abort',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:pre-header-abort',
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async (_req, scope) => {
          abortController.abort(new DOMException('client disconnected', 'AbortError'));
          throw scope.signal.reason ?? new DOMException('client disconnected', 'AbortError');
        },
      })],
    }));

    const panicSpy = vi.fn(() => jsonErrorHttpResponse(502, { error: 'unexpected panic' }));
    const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry,
      renderHostError: panicSpy,
    }));

    const res = await app.request(new Request('http://localhost/v1/test', {
      method: 'POST',
      body: '{}',
      signal: abortController.signal,
    }));
    await Promise.allSettled(bg);

    expect(res.status).toBe(499);
    expect(panicSpy).not.toHaveBeenCalled();
    expect(env.dumpStubs.stored).toHaveLength(0);

    const strayAbortEntry = compile(compose({
      name: 'test:stray-abort',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:stray-abort',
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async () => {
          throw new HttpTransportError(new DOMException('upstream timed out', 'AbortError'));
        },
      })],
    }));
    const strayAbortApp = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: strayAbortEntry,
      renderHostError: renderOpenAIHostError,
    }));
    const activeController = new AbortController();
    const strayRes = await strayAbortApp.request(new Request('http://localhost/v1/test', {
      method: 'POST',
      body: '{}',
      signal: activeController.signal,
    }));
    await Promise.allSettled(bg);
    expect(strayRes.status).toBe(502);
  });

  it('surfaces dump archive write failures to waitUntil and logs to console.error', async () => {
    const env = createTestPipelineEnv();
    const putFailure = new Error('disk full');
    env.dumpStubs.failOn('put', putFailure);
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const entry = compile(compose({
        name: 'test:ok',
        spaces: [gatewaySpace],
        request: INBOUND_HTTP_REQUEST,
        response: INBOUND_HTTP_RESPONSE,
        stages: [defineTerminal({
          name: 'test:ok',
          response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
          execute: async (): Promise<InboundHttpResponse> => ({
            'inbound.http.response': inboundHttpResponseValue(
              { status: 200, headers: [] },
              { kind: 'text', text: 'ok' },
            ),
          }),
        })],
      }));

      const app = mountAuthedTestRoute(c => servePipelineHttp(c, { entry, renderHostError: renderOpenAIHostError }));

      const res = await app.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
      expect(res.status).toBe(200);
      const settled = await Promise.allSettled(bg);
      expect(settled.some(r => r.status === 'rejected' && r.reason === putFailure)).toBe(true);
      expect(errorSpy).toHaveBeenCalledWith('[dump] archive write failed:', putFailure);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('derives record.response.upstream from exchanges.at(-1) only on translated turns', async () => {
    const env = createTestPipelineEnv();
    const runDump = async (translated: boolean) => {
      const dump = new DumpAccumulator(
        makeTestApiKey({ dumpRetentionSeconds: 3600 }),
        { method: 'POST', path: '/v1/messages', headers: [], bodyByteLength: 2, streamError: null },
        textEncoder.encode('{}'),
        Date.now(),
        { repo: env.repo, dumpStore: env.bindings.dumpStore, dumpBroker: env.bindings.dumpBroker },
      );
      if (translated) dump.setUpstreamTargetApi('openaiResponses');
      const recorder = dump.httpCapture({
        upstreamId: 'up_1',
        url: 'https://upstream.test/v1/responses',
        method: 'POST',
        headers: [['content-type', 'application/json']],
        body: textEncoder.encode('{}'),
      });
      recorder.recordResponse({ status: 500, headers: [['content-type', 'application/json']] });
      recorder.recordChunk(textEncoder.encode('{"upstream":true}'));
      recorder.finish();
      await dump.writeCaptured({
        status: 500,
        headers: [['content-type', 'application/json']],
        rawCaptured: true,
        bytes: textEncoder.encode('{"client":true}'),
        payloadBytes: 15,
        streamError: null,
      });
    };

    await runDump(false);
    await runDump(true);

    expect(env.dumpStubs.stored).toHaveLength(2);
    const [nativeRecord, translatedRecord] = env.dumpStubs.stored.map(s => s.record);
    expect(nativeRecord!.meta.targetApi).toBeNull();
    expect(nativeRecord!.response.upstream).toBeUndefined();
    expect(translatedRecord!.meta.targetApi).toBe('openaiResponses');
    expect(translatedRecord!.response.upstream).toBeDefined();
    expect(translatedRecord!.response.upstream?.status).toBe(500);
    expect(translatedRecord!.response.upstream?.body.type).toBe('bytes');
  });

  it('handles terminal stream abort and mid-stream throw cleanly in servePipelineHttp', async () => {
    const abortEnv = createTestPipelineEnv();
    const abortBg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { abortBg.push(p); });

    const abortEntry = compile(compose({
      name: 'test:stream-abort',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:stream-abort',
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async (_req, scope): Promise<InboundHttpResponse> => {
          const stream = createStream(scope, () => (async function* () {
            yield ok(sseRawFrame('part-1'));
            yield err({ kind: 'aborted' as const });
          })());
          return {
            'inbound.http.response': inboundHttpResponseValue(
              { status: 200, headers: [['content-type', 'text/event-stream']] },
              { kind: 'sse', stream },
            ),
          };
        },
      })],
    }));

    const abortApp = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: abortEntry,
      renderHostError: renderOpenAIHostError,
    }));

    const abortRes = await abortApp.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(abortRes.status).toBe(200);
    expect(await abortRes.text()).toBe('part-1');
    await Promise.allSettled(abortBg);
    const abortCaptured = abortEnv.dumpStubs.stored[0]?.record.capture?.response;
    expect(abortCaptured?.complete).toBe(false);
    expect(abortCaptured?.error).toBe('Stream aborted');
    expect(readDumpCapturedBodyLength(abortCaptured?.body)).toBe('part-1'.length);
    expect(readDumpCapturedBodyText(abortCaptured?.body)).toBe('part-1');

    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

    const entry = compile(compose({
      name: 'test:stream-throw',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:stream-throw',
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async (_req, scope): Promise<InboundHttpResponse> => {
          const stream = createStream(scope, () => (async function* () {
            yield ok(sseRawFrame('part-1'));
            throw new Error('broken pipe');
          })());
          return {
            'inbound.http.response': inboundHttpResponseValue(
              { status: 200, headers: [['content-type', 'text/event-stream']] },
              { kind: 'sse', stream },
            ),
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, { entry, renderHostError: renderOpenAIHostError }));

    const res = await app.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    await expect(res.text()).rejects.toThrow('broken pipe');
    await Promise.allSettled(bg);
    expect(env.dumpStubs.stored[0]?.record.meta.error).toMatchObject({ kind: 'failed', reason: 'broken pipe' });
  });
});

describe('parseHttpRequestBody', () => {
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();

  it('parses empty, JSON (preserving raw numbers), malformed JSON, and invalid UTF-8 request bodies', async () => {
    expect(await parseHttpRequestBody(null)).toEqual({ kind: 'none' });
    expect(await parseHttpRequestBody(new Uint8Array(0))).toEqual({ kind: 'none' });

    const jsonParsed = await parseHttpRequestBody(
      textEncoder.encode('{"big":9007199254740993,"ok":true}'),
      'application/json',
    );
    expect(jsonParsed.kind).toBe('json');
    if (jsonParsed.kind !== 'json') throw new Error('expected json body');
    expect(textDecoder.decode(serializeBufferedHttpResponseBody(jsonParsed)!)).toBe('{"big":9007199254740993,"ok":true}');

    expect(await parseHttpRequestBody(textEncoder.encode('{broken'), 'application/json')).toEqual({
      kind: 'invalid-json',
    });

    expect(await parseHttpRequestBody(textEncoder.encode('   \n\t '), 'application/json')).toEqual({
      kind: 'invalid-json',
    });

    expect(await parseHttpRequestBody(new Uint8Array([0xff, 0xfe, 0x41]))).toEqual({
      kind: 'invalid-json',
    });
  });

  it('parses multipart/form-data parts preserving repeated fields and uploaded file bytes, reporting invalid-multipart when malformed', async () => {
    const form = new FormData();
    form.append('model', 'whisper-1');
    form.append('tag[]', 'a');
    form.append('tag[]', 'b');
    form.append('file', new File([new Uint8Array([1, 2, 3, 4])], 'clip.wav', { type: 'audio/wav' }));
    const req = new Request('http://localhost/v1/audio/transcriptions', { method: 'POST', body: form });
    const bytes = new Uint8Array(await req.arrayBuffer());
    const contentType = req.headers.get('content-type');

    const parsed = await parseHttpRequestBody(bytes, contentType);
    expect(parsed).toEqual({
      kind: 'multipart',
      parts: [
        { name: 'model', value: 'whisper-1' },
        { name: 'tag[]', value: 'a' },
        { name: 'tag[]', value: 'b' },
        {
          name: 'file',
          contentType: 'audio/wav',
          value: {
            name: 'clip.wav',
            mediaType: 'audio/wav',
            bytes: new Uint8Array([1, 2, 3, 4]),
          },
        },
      ],
    });
    if (parsed.kind !== 'multipart') throw new Error('expected multipart');
    const filePart = parsed.parts[3]!.value;
    if (typeof filePart === 'string' || isLazyUploadedFile(filePart)) throw new Error('expected eager uploaded file');
    // Uploaded file bytes share the inbound ArrayBuffer zero-copy via subarray.
    expect(filePart.bytes.buffer).toBe(bytes.buffer);

    // Quoted boundary, binary CRLF payload, empty field, and omitted part Content-Type.
    const rawMultipart = textEncoder.encode(
      '--B1\r\n'
      + 'Content-Disposition: form-data; name="empty"\r\n\r\n'
      + '\r\n--B1\r\n'
      + 'Content-Disposition: form-data; name="bin"; filename="raw.bin"\r\n\r\n'
      + 'line1\r\n--B1notend\r\nline2'
      + '\r\n--B1--\r\n',
    );
    const customParsed = await parseHttpRequestBody(rawMultipart, 'multipart/form-data; boundary="B1"');
    expect(customParsed).toEqual({
      kind: 'multipart',
      parts: [
        { name: 'empty', value: '' },
        {
          name: 'bin',
          value: {
            name: 'raw.bin',
            mediaType: 'text/plain',
            bytes: textEncoder.encode('line1\r\n--B1notend\r\nline2'),
          },
        },
      ],
    });
    if (
      customParsed.kind !== 'multipart'
      || typeof customParsed.parts[1]!.value === 'string'
      || isLazyUploadedFile(customParsed.parts[1]!.value)
    ) {
      throw new Error('expected eager uploaded file');
    }
    expect(customParsed.parts[1]!.value.bytes.buffer).toBe(rawMultipart.buffer);

    const malformed = await parseHttpRequestBody(
      textEncoder.encode('not-a-multipart-body'),
      'multipart/form-data; boundary=missing-boundary',
    );
    expect(malformed).toEqual({ kind: 'invalid-multipart' });

    // Non-filename JSON & binary parts and explicit vs omitted Content-Type on file parts.
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const chunks = [
      textEncoder.encode('--S1\r\nContent-Disposition: form-data; name="request"\r\nContent-Type: application/json\r\n\r\n{"model":"m"}\r\n'),
      textEncoder.encode('--S1\r\nContent-Disposition: form-data; name="typed-bin"\r\nContent-Type: image/png\r\n\r\n'),
      pngBytes,
      textEncoder.encode('\r\n--S1\r\nContent-Disposition: form-data; name="raw-bin"\r\n\r\n'),
      pngBytes,
      textEncoder.encode('\r\n--S1\r\nContent-Disposition: form-data; name="plain-file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--S1--\r\n'),
    ];
    const totalLen = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const systemOneRaw = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      systemOneRaw.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const systemOneParsed = await parseHttpRequestBody(systemOneRaw, 'multipart/form-data; boundary=S1');
    expect(systemOneParsed).toEqual({
      kind: 'multipart',
      parts: [
        { name: 'request', contentType: 'application/json', value: '{"model":"m"}' },
        { name: 'typed-bin', contentType: 'image/png', value: { name: '', mediaType: 'image/png', bytes: pngBytes } },
        { name: 'raw-bin', value: { name: '', mediaType: 'application/octet-stream', bytes: pngBytes } },
        { name: 'plain-file', contentType: 'text/plain', value: { name: 'a.txt', mediaType: 'text/plain', bytes: textEncoder.encode('hi') } },
      ],
    });
  });

  it('streams inbound HTTP bodies into DumpSpillSession in a single pass and discards staged files on client abort', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

    let discarded = 0;
    const observedChunks: number[] = [];
    const customStore: DumpStore = {
      ...env.dumpStubs.store,
      createSession(): DumpSpillSession {
        const inner = createMemoryDumpSpillSession();
        return {
          ...inner,
          createRequestWriter(contentType) {
            const writer = inner.createRequestWriter(contentType);
            return {
              ...writer,
              async write(chunk) {
                observedChunks.push(chunk.byteLength);
                await writer.write(chunk);
              },
            };
          },
          async discard() {
            discarded += 1;
            await inner.discard();
          },
        };
      },
    };
    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    let observedParsed: InboundHttpRequestBody | null = null;
    let holdAbort!: () => void;
    const abortGate = new Promise<void>(resolve => { holdAbort = resolve; });

    const entry = compile(compose({
      name: 'test:stream-ingress',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:stream-ingress',
        services: service<GatewayServices>(),
        request: { 'inbound.http.body': required<InboundHttpRequestBody>() },
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async (req, scope): Promise<InboundHttpResponse> => {
          observedParsed = req['inbound.http.body'];
          if (req['inbound.http.body'].kind === 'json' && (req['inbound.http.body'].value as { hold?: boolean }).hold) {
            await abortGate;
            if (scope.signal.aborted) throw new Error('aborted');
          }
          return {
            'inbound.http.response': inboundHttpResponseValue(
              { status: 200, headers: [['content-type', 'application/json']] },
              { kind: 'json', value: { ok: true } },
            ),
          };
        },
      })],
    }));

    initGatewayRuntimeBindingsResolver(() => ({ ...env.bindings, dumpStore: customStore }));
    const app = mountAuthedTestRoute(
      c => servePipelineHttp(c, { entry, renderHostError: renderOpenAIHostError }),
      apiKey,
    );

    const payloadBytes = textEncoder.encode('{"hello":"🌍-stream","count":42}');
    const res = await app.request('http://localhost/v1/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          // Split right inside the 4-byte UTF-8 emoji sequence.
          controller.enqueue(payloadBytes.subarray(0, 12));
          controller.enqueue(payloadBytes.subarray(12));
          controller.close();
        },
      }),
      // @ts-expect-error undici streaming request
      duplex: 'half',
    });
    expect(res.status).toBe(200);
    await Promise.allSettled(bg.splice(0));
    expect(observedChunks).toEqual([12, payloadBytes.byteLength - 12]);
    expect(observedParsed).toEqual({ kind: 'json', value: { hello: '🌍-stream', count: 42 } });
    // Session discard runs in writeCaptured() finally to clean up any unreferenced staged files.
    expect(discarded).toBe(1);

    // Client abort before headers discards staged files and skips dump persistence.
    const abortController = new AbortController();
    const abortPromise = app.request(new Request('http://localhost/v1/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hold: true }),
      signal: abortController.signal,
    }));
    await new Promise(resolve => setTimeout(resolve, 20));
    abortController.abort(new Error('client gone'));
    holdAbort();
    const abortRes = await abortPromise;
    expect(abortRes.status).toBe(499);
    await Promise.allSettled(bg.splice(0));
    expect(discarded).toBe(2);
    expect(env.dumpStubs.stored).toHaveLength(1);
  });
});
