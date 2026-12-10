import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sseHttpBody } from '../../../../../src/data-plane/pipelines/common/lib/http-encode.ts';
import {
  servePipelineHttp,
  stripFlowayAuthHeaders,
} from '../../../../../src/data-plane/pipelines/common/lib/http-host.ts';
import {
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpSpace,
  type GatewayServices,
  type InboundHttpResponse,
} from '../../../../../src/data-plane/pipelines/common/space.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import type { AuthVars } from '../../../../../src/middleware/auth.ts';
import { initBackgroundSchedulerResolver } from '../../../../../src/runtime/background.ts';
import { trackBackground } from '../../../../test-utils/background-tracker.ts';
import { createTestPipelineEnv, makeTestApiKey, makeTestUser } from '../test-fixtures.ts';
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
  parseJSONWithRawNumbers,
  sseFrame,
  sseRawFrame,
  type HttpRequestBody,
} from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();

const inboundHttpResponseSlots = () => ({
  'inbound.http.head': required<InboundHttpResponse['inbound.http.head']>(),
  'inbound.http.body': required<InboundHttpResponse['inbound.http.body']>(),
});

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
    let observedBody: HttpRequestBody | null = null;

    const entry = compile(compose({
      name: 'test:echo',
      spaces: [inboundHttpSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:echo',
        services: service<GatewayServices>(),
        request: {
          'inbound.http.headers': required<HttpHeaders>(),
          'inbound.http.body': required<HttpRequestBody>(),
        },
        response: inboundHttpResponseSlots(),
        execute: async (req, scope): Promise<InboundHttpResponse> => {
          observedHeaders = req['inbound.http.headers'];
          observedBody = req['inbound.http.body'];
          scope.services.dump?.requestedModel('gpt-test');
          return {
            'inbound.http.head': {
              status: 200,
              headers: [['content-type', 'application/json'], ['x-upstream', 'yes']],
            },
            'inbound.http.body': {
              kind: 'json',
              value: parseJSONWithRawNumbers('{"ok":true,"id":9007199254740993}'),
            },
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry,
      resolveBindings: () => env.bindings,
    }));

    const res = await app.request('http://localhost/v1/test', {
      method: 'POST',
      headers: {
        authorization: 'Bearer secret-key',
        'x-api-key': 'secret-anthropic',
        'x-goog-api-key': 'secret-gemini',
        'x-floway-session': 'secret-session',
        'x-custom-pass': 'kept',
        'content-type': 'application/json',
      },
      body: '{"hello":"world"}',
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true,"id":9007199254740993}');
    await Promise.allSettled(bg);

    for (const authHeader of ['authorization', 'x-api-key', 'x-goog-api-key', 'x-floway-session']) {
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
      spaces: [inboundHttpSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:stream',
        response: inboundHttpResponseSlots(),
        execute: async (_req, scope): Promise<InboundHttpResponse> => {
          const stream = createStream(scope, () => (async function* () {
            yield ok(sseFrame('chunk-1'));
            yield ok(sseRawFrame(''));
            yield ok(sseFrame('chunk-2'));
          })());
          return {
            'inbound.http.head': {
              status: 200,
              headers: [['content-type', 'text/event-stream']],
            },
            'inbound.http.body': sseHttpBody(stream),
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry,
      resolveBindings: () => env.bindings,
    }));

    const expectedWire = 'data: chunk-1\n\ndata: chunk-2\n\n';
    const res = await app.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(expectedWire);
    await Promise.allSettled(bg);

    expect(env.dumpStubs.stored).toHaveLength(1);
    const stored = env.dumpStubs.stored[0]!.record;
    expect(stored.meta.responseBytes).toBe(expectedWire.length);
    expect(stored.capture?.response).toEqual({
      body: { encoding: 'utf8', data: expectedWire },
      complete: true,
      error: null,
    });
  });

  it('strips bodies on 204/304 responses and renders pre-header panics via custom or default panicResponse', async () => {
    expect(stripFlowayAuthHeaders([['Authorization', 'Bearer x'], ['X-Keep', '1']])).toEqual([['X-Keep', '1']]);

    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

    const noContentEntry = compile(compose({
      name: 'test:204',
      spaces: [inboundHttpSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:204',
        response: inboundHttpResponseSlots(),
        execute: async (): Promise<InboundHttpResponse> => ({
          'inbound.http.head': { status: 204, headers: [] },
          'inbound.http.body': { kind: 'text', text: 'must-be-stripped' },
        }),
      })],
    }));

    const app204 = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: noContentEntry,
      resolveBindings: () => env.bindings,
    }));
    const res204 = await app204.request('http://localhost/v1/test', { method: 'GET' });
    expect(res204.status).toBe(204);
    expect(await res204.text()).toBe('');

    const panicEntry = compile(compose({
      name: 'test:panic',
      spaces: [inboundHttpSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:panic',
        response: inboundHttpResponseSlots(),
        execute: async () => {
          throw new Error('pre-header boom');
        },
      })],
    }));

    const defaultPanicApp = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: panicEntry,
      resolveBindings: () => env.bindings,
    }));
    const defaultRes = await defaultPanicApp.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(defaultRes.status).toBe(502);
    const defaultJson = await defaultRes.json() as { error: { message: string } };
    expect(defaultJson.error.message).toContain('pre-header boom');

    const geminiPanicApp = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: panicEntry,
      resolveBindings: () => env.bindings,
      panicResponse: error => Response.json({ error: { code: 500, message: String(error) } }, { status: 500 }),
    }));
    const geminiRes = await geminiPanicApp.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(geminiRes.status).toBe(500);
    await Promise.allSettled(bg);
  });

  it('terminates cleanly on pre-header client abort without rendering a 502 panic or archiving a panic dump', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
    const abortController = new AbortController();

    const entry = compile(compose({
      name: 'test:pre-header-abort',
      spaces: [inboundHttpSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:pre-header-abort',
        response: inboundHttpResponseSlots(),
        execute: async (_req, scope) => {
          abortController.abort(new DOMException('client disconnected', 'AbortError'));
          throw scope.signal.reason ?? new DOMException('client disconnected', 'AbortError');
        },
      })],
    }));

    const panicSpy = vi.fn(() => Response.json({ error: 'unexpected panic' }, { status: 502 }));
    const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry,
      resolveBindings: () => env.bindings,
      panicResponse: panicSpy,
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
        spaces: [inboundHttpSpace],
        request: INBOUND_HTTP_REQUEST,
        response: INBOUND_HTTP_RESPONSE,
        stages: [defineTerminal({
          name: 'test:ok',
          response: inboundHttpResponseSlots(),
          execute: async (): Promise<InboundHttpResponse> => ({
            'inbound.http.head': { status: 200, headers: [] },
            'inbound.http.body': { kind: 'text', text: 'ok' },
          }),
        })],
      }));

      const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
        entry,
        resolveBindings: () => env.bindings,
      }));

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
    const tasks: Promise<unknown>[] = [];
    const runDump = async (translated: boolean) => {
      const dump = new DumpAccumulator(
        makeTestApiKey({ dumpRetentionSeconds: 3600 }),
        { method: 'POST', path: '/v1/messages', headers: [], bodyByteLength: 2, streamError: null },
        textEncoder.encode('{}'),
        Date.now(),
        p => { tasks.push(p); },
        false,
        undefined,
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
    await Promise.all(tasks);

    expect(env.dumpStubs.stored).toHaveLength(2);
    const [nativeRecord, translatedRecord] = env.dumpStubs.stored.map(s => s.record);
    expect(nativeRecord!.meta.targetApi).toBeNull();
    expect(nativeRecord!.response.upstream).toBeUndefined();
    expect(translatedRecord!.meta.targetApi).toBe('openaiResponses');
    expect(translatedRecord!.response.upstream).toBeDefined();
    expect(translatedRecord!.response.upstream?.status).toBe(500);
    expect(translatedRecord!.response.upstream?.body.type).toBe('bytes');
  });

  it('handles terminal stream Err cleanly in servePipelineHttp', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });

    const entry = compile(compose({
      name: 'test:stream-err',
      spaces: [inboundHttpSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [defineTerminal({
        name: 'test:stream-err',
        response: inboundHttpResponseSlots(),
        execute: async (_req, scope): Promise<InboundHttpResponse> => {
          const stream = createStream(scope, () => (async function* () {
            yield ok(sseRawFrame('part-1'));
            yield err({ kind: 'transport' as const, error: new Error('broken pipe') });
          })());
          return {
            'inbound.http.head': { status: 200, headers: [['content-type', 'text/event-stream']] },
            'inbound.http.body': sseHttpBody(stream),
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry,
      resolveBindings: () => env.bindings,
    }));

    const res = await app.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    await expect(res.text()).rejects.toThrow('broken pipe');
    await Promise.allSettled(bg);
    expect(env.dumpStubs.stored[0]?.record.meta.error).toMatchObject({ kind: 'failed', reason: 'broken pipe' });
  });
});
