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
import {
  encodeBase64,
  isLazyText,
  parseJSONWithRawNumbers,
  unspillAllLazyText,
  type LazyText,
} from '@floway-dev/json-shared';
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
import { OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA } from '@floway-dev/protocols/openai-responses';
import { MemoryFileStore } from '@floway-dev/test-utils';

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
  initRuntimeKind('node');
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
        { method: 'POST', path: '/v1/messages', headers: [] },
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

describe('inbound large-request offloading', () => {
  class TrackingFileStore extends MemoryFileStore {
    private readonly liveKeys = new Set<string>();

    override async put(key: string, body: Uint8Array): Promise<void> {
      await super.put(key, body);
      this.liveKeys.add(key);
    }

    override async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
      await super.putStream(key, body);
      this.liveKeys.add(key);
    }

    override async deleteKeys(keys: readonly string[]): Promise<void> {
      await super.deleteKeys(keys);
      for (const key of keys) this.liveKeys.delete(key);
    }

    keys(): string[] {
      return [...this.liveKeys];
    }
  }

  const LEAF_SIZE_ABOVE_THRESHOLD = 128 * 1024 + 4096;

  const makeLargeMultimodalPayload = () => {
    const rawPng = new Uint8Array(3_200_000);
    for (let i = 0; i < rawPng.byteLength; i++) rawPng[i] = (i * 29 + 5) & 0xff;
    const dataUrl = `data:image/png;base64,${encodeBase64(rawPng)}`;
    const largeText = `Prefix "quoted"\n中文😀${'segment-'.repeat(Math.ceil(LEAF_SIZE_ABOVE_THRESHOLD / 8))}`;
    const largeEncrypted = 'e'.repeat(LEAF_SIZE_ABOVE_THRESHOLD);
    const payload = {
      model: 'gpt-test',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_image', image_url: dataUrl },
            { type: 'input_text', text: largeText },
          ],
        },
        {
          type: 'reasoning',
          encrypted_content: largeEncrypted,
        },
      ],
    };
    const json = JSON.stringify(payload);
    return { payload, json, dataUrl, largeText, largeEncrypted };
  };

  it('skips siteSettings lookup for bodies below 4 MiB even when a schema-eligible field exceeds 128 KiB', async () => {
    const env = createTestPipelineEnv({ fileStore: new MemoryFileStore() });
    const siteSettingsSpy = vi.spyOn(env.repo.siteSettings, 'get');
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

    let observedBody: InboundHttpRequestBody | null = null;
    const entry = compile(compose({
      name: 'test:under-threshold',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:under-threshold',
        request: { 'inbound.http.body': required<InboundHttpRequestBody>() },
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async req => {
          observedBody = req['inbound.http.body'];
          return {
            'inbound.http.response': inboundHttpResponseValue(
              { status: 200, headers: [['content-type', 'application/json']] },
              { kind: 'json', value: { ok: true } },
            ),
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(
      c => servePipelineHttp(c, {
        entry,
        renderHostError: renderOpenAIHostError,
        spillSchema: OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
      }),
      makeTestApiKey({ dumpRetentionSeconds: null }),
    );
    initRuntimeKind('cloudflare');

    const smallLargeField = 'x'.repeat(LEAF_SIZE_ABOVE_THRESHOLD);
    const req = new Request('http://localhost/v1/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instructions: smallLargeField }),
    });
    Object.defineProperty(req, 'cf', { value: { colo: 'SJC' } });
    const res = await app.request(req);
    expect(res.status).toBe(200);
    await Promise.allSettled(bg);

    expect(siteSettingsSpy).not.toHaveBeenCalled();
    expect(observedBody).toEqual({ kind: 'json', value: { instructions: smallLargeField } });
  });

  it('respects runtime defaults, route spillSchema, and site_settings overrides for >= 4 MiB requests, keeping non-spilled keys inline and cleaning up staged blobs', async () => {
    const { payload, json, dataUrl, largeText, largeEncrypted } = makeLargeMultimodalPayload();

    const runCase = async (
      runtime: 'node' | 'cloudflare',
      setting: boolean | null,
      chunked: boolean,
      withSpillSchema = true,
    ) => {
      const files = new TrackingFileStore();
      const env = createTestPipelineEnv({ fileStore: files });
      await env.repo.siteSettings.save({ siteName: null, offloadLargeRequestFields: setting });
      const bg: Promise<unknown>[] = [];
      initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

      let sawLazyImage = false;
      let sawLazyText = false;
      let encryptedType = '';
      let restoredPayload: unknown = null;

      const entry = compile(compose({
        name: 'test:offload-check',
        spaces: [gatewaySpace],
        request: INBOUND_HTTP_REQUEST,
        response: INBOUND_HTTP_RESPONSE,
        stages: [defineTerminal({
          name: 'test:offload-check',
          services: service<GatewayServices>(),
          request: { 'inbound.http.body': required<InboundHttpRequestBody>() },
          response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
          execute: async (req, scope) => {
            if (req['inbound.http.body'].kind !== 'json') throw new Error('expected json');
            const value = req['inbound.http.body'].value as {
              input: [
                { content: [{ image_url: unknown }, { text: unknown }] },
                { encrypted_content: unknown },
              ];
            };
            const img = value.input[0].content[0].image_url;
            const txt = value.input[0].content[1].text;
            sawLazyImage = isLazyText(img);
            sawLazyText = isLazyText(txt);
            encryptedType = typeof value.input[1].encrypted_content;
            restoredPayload = await unspillAllLazyText(value, scope.services.fileStore);
            return {
              'inbound.http.response': inboundHttpResponseValue(
                { status: 200, headers: [['content-type', 'application/json']] },
                { kind: 'json', value: { ok: true } },
              ),
            };
          },
        })],
      }));

      const app = mountAuthedTestRoute(
        c => servePipelineHttp(c, {
          entry,
          renderHostError: renderOpenAIHostError,
          ...(withSpillSchema ? { spillSchema: OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA } : {}),
        }),
        makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      );
      initRuntimeKind(runtime);

      const bytes = textEncoder.encode(json);
      const bodyInit = chunked
        ? new ReadableStream<Uint8Array>({
            start(controller) {
              const step = 256 * 1024;
              for (let off = 0; off < bytes.byteLength; off += step) {
                controller.enqueue(bytes.subarray(off, Math.min(off + step, bytes.byteLength)));
              }
              controller.close();
            },
          })
        : json;

      const req = new Request('http://localhost/v1/test', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(chunked ? {} : { 'content-length': String(bytes.byteLength) }),
        },
        body: bodyInit,
        ...(chunked ? { duplex: 'half' } : {}),
      } as RequestInit);
      if (runtime === 'cloudflare') {
        Object.defineProperty(req, 'cf', { value: { colo: 'SJC' } });
      }
      const res = await app.request(req);
      expect(res.status).toBe(200);
      await Promise.allSettled(bg);

      return {
        sawLazyImage,
        sawLazyText,
        encryptedType,
        restoredPayload,
        remainingFileKeys: files.keys(),
        dumpCount: env.dumpStubs.stored.length,
        dumpRequestBytes: env.dumpStubs.stored[0]?.record.meta.requestBytes,
      };
    };

    const nodeDefault = await runCase('node', null, false);
    expect(nodeDefault.sawLazyImage).toBe(false);
    expect(nodeDefault.sawLazyText).toBe(false);
    expect(nodeDefault.restoredPayload).toEqual(payload);

    const cfDefault = await runCase('cloudflare', null, false);
    expect(cfDefault.sawLazyImage).toBe(true);
    expect(cfDefault.sawLazyText).toBe(true);
    expect(cfDefault.encryptedType).toBe('string');
    expect(cfDefault.restoredPayload).toEqual({
      ...payload,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: dataUrl }, { type: 'input_text', text: largeText }] },
        { type: 'reasoning', encrypted_content: largeEncrypted },
      ],
    });
    expect(cfDefault.remainingFileKeys).toEqual([]);
    expect(cfDefault.dumpCount).toBe(1);
    expect(cfDefault.dumpRequestBytes).toBe(textEncoder.encode(json).byteLength);

    const cfDisabled = await runCase('cloudflare', false, false);
    expect(cfDisabled.sawLazyImage).toBe(false);
    expect(cfDisabled.sawLazyText).toBe(false);

    const nodeEnabledChunked = await runCase('node', true, true);
    expect(nodeEnabledChunked.sawLazyImage).toBe(true);
    expect(nodeEnabledChunked.sawLazyText).toBe(true);
    expect(nodeEnabledChunked.restoredPayload).toEqual(payload);
    expect(nodeEnabledChunked.remainingFileKeys).toEqual([]);

    const noSchemaRoute = await runCase('cloudflare', true, false, false);
    expect(noSchemaRoute.sawLazyImage).toBe(false);
    expect(noSchemaRoute.sawLazyText).toBe(false);
    expect(noSchemaRoute.restoredPayload).toEqual(payload);
  });

  it('keeps offloaded blobs alive while an SSE stream and background tasks run, then deletes them on teardown', async () => {
    const { json, dataUrl } = makeLargeMultimodalPayload();
    const files = new TrackingFileStore();
    const env = createTestPipelineEnv({ fileStore: files });
    await env.repo.siteSettings.save({ siteName: null, offloadLargeRequestFields: true });
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

    let releaseSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>(resolve => { releaseSecondChunk = resolve; });
    let releaseBackground!: () => void;
    const backgroundGate = new Promise<void>(resolve => { releaseBackground = resolve; });
    let capturedLazy: LazyText | null = null;
    let capturedFileStore: GatewayServices['fileStore'] | null = null;
    let backgroundReadMatched = false;

    const entry = compile(compose({
      name: 'test:offload-sse',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:offload-sse',
        services: service<GatewayServices>(),
        request: { 'inbound.http.body': required<InboundHttpRequestBody>() },
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async (req, scope): Promise<InboundHttpResponse> => {
          const val = (req['inbound.http.body'] as { kind: 'json'; value: { input: [{ content: [{ image_url: LazyText }] }] } }).value;
          capturedLazy = val.input[0].content[0].image_url;
          capturedFileStore = scope.services.fileStore;
          scope.detach(async () => {
            await backgroundGate;
            const restored = await unspillAllLazyText(capturedLazy, scope.services.fileStore);
            backgroundReadMatched = restored === dataUrl;
          });
          const stream = createStream(scope, () => (async function* () {
            yield ok(sseFrame('first'));
            await secondChunkGate;
            yield ok(sseFrame('second'));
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

    const app = mountAuthedTestRoute(
      c => servePipelineHttp(c, {
        entry,
        renderHostError: renderOpenAIHostError,
        spillSchema: OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
      }),
      makeTestApiKey({ dumpRetentionSeconds: null }),
    );

    const res = await app.request('http://localhost/v1/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: json,
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('data: first\n\n');

    expect(files.keys()).toHaveLength(1);
    expect(await unspillAllLazyText(capturedLazy, capturedFileStore!)).toBe(dataUrl);

    releaseSecondChunk();
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toBe('data: second\n\n');
    expect((await reader.read()).done).toBe(true);

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(files.keys()).toHaveLength(1);

    releaseBackground();
    await Promise.allSettled(bg);
    expect(backgroundReadMatched).toBe(true);
    expect(files.keys()).toEqual([]);
  });

  it('cleans up staged pack immediately when a >= 4 MiB JSON body fails syntax validation mid-stream', async () => {
    const { json } = makeLargeMultimodalPayload();
    const brokenJson = `${json.slice(0, -10)}<<<not-json`;
    const files = new TrackingFileStore();
    const env = createTestPipelineEnv({ fileStore: files });
    await env.repo.siteSettings.save({ siteName: null, offloadLargeRequestFields: true });
    const stageSpy = vi.spyOn(env.repo.spilledFiles, 'stageInboundPack');
    const putStreamSpy = vi.spyOn(files, 'putStream');
    const deleteKeysSpy = vi.spyOn(files, 'deleteKeys');
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

    let observedBody: InboundHttpRequestBody | null = null;
    const entry = compile(compose({
      name: 'test:offload-broken-json',
      spaces: [gatewaySpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:offload-broken-json',
        request: { 'inbound.http.body': required<InboundHttpRequestBody>() },
        response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
        execute: async req => {
          observedBody = req['inbound.http.body'];
          return {
            'inbound.http.response': inboundHttpResponseValue(
              { status: 400, headers: [['content-type', 'application/json']] },
              { kind: 'json', value: { error: 'invalid json' } },
            ),
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(
      c => servePipelineHttp(c, {
        entry,
        renderHostError: renderOpenAIHostError,
        spillSchema: OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
      }),
      makeTestApiKey({ dumpRetentionSeconds: null }),
    );

    const res = await app.request('http://localhost/v1/test', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: brokenJson,
    });
    expect(res.status).toBe(400);
    await Promise.allSettled(bg);
    expect(observedBody).toEqual({ kind: 'invalid-json' });
    expect(stageSpy).toHaveBeenCalledTimes(1);
    const stagedPackKey = stageSpy.mock.calls[0]![0];
    expect(putStreamSpy).toHaveBeenCalledTimes(1);
    await expect(putStreamSpy.mock.results[0]!.value).rejects.toThrow();
    expect(deleteKeysSpy).toHaveBeenCalledWith([stagedPackKey]);
    expect(await env.repo.spilledFiles.claimCollectible('verify', Date.now() + 3_600_000, Date.now() + 3_600_000, 10)).toEqual([]);
  });

  it('offloads >= 4 MiB multipart file parts into one pack with single-pass dump capture, skips siteSettings below 4 MiB, and cleans up staged packs on truncation', async () => {
    const boundary = 'mp-offload-boundary';
    const buildMultipartBytes = (parts: readonly {
      readonly name: string;
      readonly filename?: string;
      readonly contentType?: string;
      readonly body: Uint8Array | string;
    }[], close = true): Uint8Array => {
      const chunks: Uint8Array[] = [];
      for (const part of parts) {
        const disp = part.filename === undefined
          ? `name="${part.name}"`
          : `name="${part.name}"; filename="${part.filename}"`;
        const ct = part.contentType === undefined ? '' : `Content-Type: ${part.contentType}\r\n`;
        chunks.push(textEncoder.encode(`--${boundary}\r\nContent-Disposition: form-data; ${disp}\r\n${ct}\r\n`));
        chunks.push(typeof part.body === 'string' ? textEncoder.encode(part.body) : part.body);
        chunks.push(textEncoder.encode('\r\n'));
      }
      if (close) chunks.push(textEncoder.encode(`--${boundary}--\r\n`));
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    };

    const fileA = new Uint8Array(2_300_000);
    for (let i = 0; i < fileA.byteLength; i++) fileA[i] = (i * 19 + 7) & 0xff;
    const fileB = new Uint8Array(2_100_000);
    for (let i = 0; i < fileB.byteLength; i++) fileB[i] = (i * 31 + 13) & 0xff;
    const smallFile = new Uint8Array(200_000);
    for (let i = 0; i < smallFile.byteLength; i++) smallFile[i] = i & 0xff;

    // 1. Below 4 MiB multipart skips siteSettings lookup and stays eager.
    {
      const env = createTestPipelineEnv({ fileStore: new MemoryFileStore() });
      const siteSettingsSpy = vi.spyOn(env.repo.siteSettings, 'get');
      const bg: Promise<unknown>[] = [];
      initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

      let observedBody: InboundHttpRequestBody | null = null;
      const entry = compile(compose({
        name: 'test:mp-under-threshold',
        spaces: [gatewaySpace],
        request: INBOUND_HTTP_REQUEST,
        response: INBOUND_HTTP_RESPONSE,
        stages: [defineTerminal({
          name: 'test:mp-under-threshold',
          request: { 'inbound.http.body': required<InboundHttpRequestBody>() },
          response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
          execute: async req => {
            observedBody = req['inbound.http.body'];
            return {
              'inbound.http.response': inboundHttpResponseValue(
                { status: 200, headers: [['content-type', 'application/json']] },
                { kind: 'json', value: { ok: true } },
              ),
            };
          },
        })],
      }));
      const app = mountAuthedTestRoute(
        c => servePipelineHttp(c, { entry, renderHostError: renderOpenAIHostError }),
        makeTestApiKey({ dumpRetentionSeconds: null }),
      );
      initRuntimeKind('cloudflare');

      const smallBody = buildMultipartBytes([
        { name: 'model', body: 'whisper-1' },
        { name: 'file', filename: 'small.wav', contentType: 'audio/wav', body: smallFile },
      ]);
      const req = new Request('http://localhost/v1/test', {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: smallBody as Uint8Array<ArrayBuffer>,
      });
      Object.defineProperty(req, 'cf', { value: { colo: 'SJC' } });
      expect((await app.request(req)).status).toBe(200);
      await Promise.allSettled(bg);
      expect(siteSettingsSpy).not.toHaveBeenCalled();
      if (observedBody === null || (observedBody as InboundHttpRequestBody).kind !== 'multipart') {
        throw new Error('expected multipart');
      }
      const partVal = (observedBody as Extract<InboundHttpRequestBody, { kind: 'multipart' }>).parts[1]!.value;
      expect(typeof partVal !== 'string' && !isLazyUploadedFile(partVal)).toBe(true);
    }

    // 2. >= 4 MiB multipart (declared Content-Length and chunked) packs multiple large files into 1 pack, streams dump, and respects node/cloudflare defaults + overrides.
    const largeMultipart = buildMultipartBytes([
      { name: 'model', body: 'gpt-image-1' },
      { name: 'image[]', filename: 'a.bin', contentType: 'application/octet-stream', body: fileA },
      { name: 'image[]', filename: 'b.bin', contentType: 'application/octet-stream', body: fileB },
    ]);

    const runLarge = async (runtime: 'node' | 'cloudflare', setting: boolean | null, chunked: boolean) => {
      const files = new TrackingFileStore();
      const putStreamSpy = vi.spyOn(files, 'putStream');
      const env = createTestPipelineEnv({ fileStore: files });
      await env.repo.siteSettings.save({ siteName: null, offloadLargeRequestFields: setting });
      const bg: Promise<unknown>[] = [];
      initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

      let lazyFlags: boolean[] = [];
      let restoredFiles: Uint8Array[] = [];
      const entry = compile(compose({
        name: 'test:mp-offload',
        spaces: [gatewaySpace],
        request: INBOUND_HTTP_REQUEST,
        response: INBOUND_HTTP_RESPONSE,
        stages: [defineTerminal({
          name: 'test:mp-offload',
          services: service<GatewayServices>(),
          request: { 'inbound.http.body': required<InboundHttpRequestBody>() },
          response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
          execute: async (req, scope) => {
            if (req['inbound.http.body'].kind !== 'multipart') throw new Error('expected multipart');
            lazyFlags = [];
            restoredFiles = [];
            for (const part of req['inbound.http.body'].parts) {
              if (typeof part.value === 'string') continue;
              const isLazy = isLazyUploadedFile(part.value);
              lazyFlags.push(isLazy);
              if (isLazy) {
                const only = part.value.lazyBase64.chunks[0]!;
                if (only.kind !== 'blob') throw new Error('expected blob');
                restoredFiles.push((await scope.services.fileStore.get(only.blob.fileKey))!);
              } else {
                restoredFiles.push(part.value.bytes);
              }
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
      const app = mountAuthedTestRoute(
        c => servePipelineHttp(c, { entry, renderHostError: renderOpenAIHostError }),
        makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      );
      initRuntimeKind(runtime);

      const bodyInit = chunked
        ? new ReadableStream<Uint8Array>({
            start(controller) {
              const step = 256 * 1024;
              for (let off = 0; off < largeMultipart.byteLength; off += step) {
                controller.enqueue(largeMultipart.subarray(off, Math.min(off + step, largeMultipart.byteLength)));
              }
              controller.close();
            },
          })
        : largeMultipart as Uint8Array<ArrayBuffer>;
      const req = new Request('http://localhost/v1/test', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          ...(chunked ? {} : { 'content-length': String(largeMultipart.byteLength) }),
        },
        body: bodyInit,
        ...(chunked ? { duplex: 'half' } : {}),
      } as RequestInit);
      if (runtime === 'cloudflare') {
        Object.defineProperty(req, 'cf', { value: { colo: 'SJC' } });
      }
      expect((await app.request(req)).status).toBe(200);
      await Promise.allSettled(bg);
      return {
        lazyFlags,
        restoredFiles,
        packWrites: putStreamSpy.mock.calls.length,
        remainingFileKeys: files.keys(),
        dumpRequestBytes: env.dumpStubs.stored[0]?.record.meta.requestBytes,
      };
    };

    const cfDefault = await runLarge('cloudflare', null, false);
    expect(cfDefault.lazyFlags).toEqual([true, true]);
    expect(cfDefault.packWrites).toBe(1);
    expect(cfDefault.restoredFiles).toEqual([fileA, fileB]);
    expect(cfDefault.remainingFileKeys).toEqual([]);
    expect(cfDefault.dumpRequestBytes).toBe(largeMultipart.byteLength);

    const nodeDefault = await runLarge('node', null, false);
    expect(nodeDefault.lazyFlags).toEqual([false, false]);
    expect(nodeDefault.packWrites).toBe(0);
    expect(nodeDefault.restoredFiles).toEqual([fileA, fileB]);

    const nodeChunkedEnabled = await runLarge('node', true, true);
    expect(nodeChunkedEnabled.lazyFlags).toEqual([true, true]);
    expect(nodeChunkedEnabled.packWrites).toBe(1);
    expect(nodeChunkedEnabled.restoredFiles).toEqual([fileA, fileB]);
    expect(nodeChunkedEnabled.remainingFileKeys).toEqual([]);

    // 3. Truncated >= 4 MiB multipart after spilling cleans up staged pack immediately.
    {
      const files = new TrackingFileStore();
      const env = createTestPipelineEnv({ fileStore: files });
      await env.repo.siteSettings.save({ siteName: null, offloadLargeRequestFields: true });
      const stageSpy = vi.spyOn(env.repo.spilledFiles, 'stageInboundPack');
      const deleteKeysSpy = vi.spyOn(files, 'deleteKeys');
      const bg: Promise<unknown>[] = [];
      initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

      let observedBody: InboundHttpRequestBody | null = null;
      const entry = compile(compose({
        name: 'test:mp-truncated',
        spaces: [gatewaySpace],
        request: INBOUND_HTTP_REQUEST,
        response: INBOUND_HTTP_RESPONSE,
        stages: [defineTerminal({
          name: 'test:mp-truncated',
          request: { 'inbound.http.body': required<InboundHttpRequestBody>() },
          response: { 'inbound.http.response': required<InboundHttpResponseValue>() },
          execute: async req => {
            observedBody = req['inbound.http.body'];
            return {
              'inbound.http.response': inboundHttpResponseValue(
                { status: 400, headers: [['content-type', 'application/json']] },
                { kind: 'json', value: { error: 'invalid multipart' } },
              ),
            };
          },
        })],
      }));
      const app = mountAuthedTestRoute(
        c => servePipelineHttp(c, { entry, renderHostError: renderOpenAIHostError }),
        makeTestApiKey({ dumpRetentionSeconds: null }),
      );
      const truncated = buildMultipartBytes([
        { name: 'file', filename: 'a.bin', contentType: 'application/octet-stream', body: fileA },
        { name: 'file2', filename: 'b.bin', contentType: 'application/octet-stream', body: fileB },
      ], false);
      const res = await app.request('http://localhost/v1/test', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(truncated.byteLength),
        },
        body: truncated as Uint8Array<ArrayBuffer>,
      });
      expect(res.status).toBe(400);
      await Promise.allSettled(bg);
      expect(observedBody).toEqual({ kind: 'invalid-multipart' });
      expect(stageSpy).toHaveBeenCalledTimes(1);
      expect(deleteKeysSpy).toHaveBeenCalledWith([stageSpy.mock.calls[0]![0]]);
      expect(files.keys()).toEqual([]);
      expect(await env.repo.spilledFiles.claimCollectible('verify', Date.now() + 3_600_000, Date.now() + 3_600_000, 10)).toEqual([]);
    }
  });
});
