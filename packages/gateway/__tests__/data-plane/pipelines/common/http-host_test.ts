import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createTestPipelineEnv, makeTestApiKey, makeTestUser } from './test-fixtures.ts';
import {
  allowsBody,
  FLOWAY_AUTH_HEADERS,
  servePipelineHttp,
  stripFlowayAuthHeaders,
} from '../../../../src/data-plane/pipelines/common/http-host.ts';
import { gatewayHttpBaseSpace } from '../../../../src/data-plane/pipelines/common/space.ts';
import { DumpAccumulator } from '../../../../src/dump/accumulator.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import {
  compile,
  createStream,
  err,
  ok,
  required,
  type HttpHeaders,
  type LogEntry,
} from '@floway-dev/pipeline';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';

const textEncoder = new TextEncoder();

const mountAuthedTestRoute = (
  handler: (c: Parameters<typeof servePipelineHttp>[0]) => Promise<Response>,
  apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 }),
) => {
  initRuntimeKind('node');
  initEnv(() => undefined);
  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', makeTestUser());
    await next();
  });
  app.all('/v1/test', handler);
  return app;
};

describe('servePipelineHttp & DumpAccumulator', () => {
  it('strips Floway auth headers at ingress, serves buffered body, and omits record.response.upstream on native turns', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];
    let observedHeaders: HttpHeaders = [];
    let observedBody: string | null = null;

    const entry = compile(gatewayHttpBaseSpace.compose('test:echo', {
      request: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
      response: {
        'http.status': required,
        'http.headers': required,
        'http.body': required,
      },
      stages: [gatewayHttpBaseSpace.stage.terminal({
        name: 'test:echo',
        request: {
          'http.headers': required,
          'http.body': required,
        },
        response: {
          'http.status': required,
          'http.headers': required,
          'http.body': required,
        },
        execute: async (req, scope) => {
          observedHeaders = req['http.headers'];
          observedBody = req['http.body'] === null ? null : new TextDecoder().decode(req['http.body']);
          scope.services.dump?.requestedModel('gpt-test');
          return {
            'http.status': 200,
            'http.headers': [['content-type', 'application/json'], ['x-upstream', 'yes']],
            'http.body': textEncoder.encode('{"ok":true}'),
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry,
      resolveBindings: () => env.bindings,
      waitUntil: () => p => { bg.push(p); },
      serviceOverrides: () => ({ externalResourceFetcher: async () => new Response(null, { status: 404 }) }),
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
    expect(await res.text()).toBe('{"ok":true}');
    await Promise.allSettled(bg);

    for (const authHeader of FLOWAY_AUTH_HEADERS) {
      expect(observedHeaders.some(([name]) => name.toLowerCase() === authHeader)).toBe(false);
    }
    expect(observedHeaders).toContainEqual(['x-custom-pass', 'kept']);
    expect(observedBody).toBe('{"hello":"world"}');

    expect(env.dumpStubs.stored).toHaveLength(1);
    const record = env.dumpStubs.stored[0]!.record;
    expect(record.meta.model).toBe('gpt-test');
    expect(record.meta.targetApi).toBeNull();
    expect(record.response.upstream).toBeUndefined();
    expect(record.capture?.response?.complete).toBe(true);
  });

  it('streams chunks through one ReadableStream without teeing and captures exact bytes into dump', async () => {
    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];

    const entry = compile(gatewayHttpBaseSpace.compose('test:stream', {
      request: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
      response: {
        'http.status': required,
        'http.headers': required,
        'http.body': required,
      },
      stages: [gatewayHttpBaseSpace.stage.terminal({
        name: 'test:stream',
        response: {
          'http.status': required,
          'http.headers': required,
          'http.body': required,
        },
        execute: async (_req, scope) => {
          const stream = createStream(scope, () => (async function* () {
            yield ok(textEncoder.encode('chunk-1\n'));
            yield ok(new Uint8Array(0));
            yield ok(textEncoder.encode('chunk-2\n'));
          })());
          return {
            'http.status': 200,
            'http.headers': [['content-type', 'text/event-stream']],
            'http.body': stream,
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry,
      resolveBindings: () => env.bindings,
      waitUntil: () => p => { bg.push(p); },
      serviceOverrides: () => ({ externalResourceFetcher: async () => new Response(null, { status: 404 }) }),
    }));

    const res = await app.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('chunk-1\nchunk-2\n');
    await Promise.allSettled(bg);

    expect(env.dumpStubs.stored).toHaveLength(1);
    const stored = env.dumpStubs.stored[0]!.record;
    expect(stored.meta.responseBytes).toBe(16);
    expect(stored.capture?.response).toEqual({
      body: { encoding: 'utf8', data: 'chunk-1\nchunk-2\n' },
      complete: true,
      error: null,
    });
  });

  it('enforces allowsBody at the HTTP host boundary and renders pre-header panics via custom or default panicResponse', async () => {
    expect(allowsBody(200)).toBe(true);
    expect(allowsBody(204)).toBe(false);
    expect(allowsBody(205)).toBe(false);
    expect(allowsBody(304)).toBe(false);
    expect(allowsBody(101)).toBe(false);

    expect(stripFlowayAuthHeaders([['Authorization', 'Bearer x'], ['X-Keep', '1']])).toEqual([['X-Keep', '1']]);

    const env = createTestPipelineEnv();
    const bg: Promise<unknown>[] = [];

    const noContentEntry = compile(gatewayHttpBaseSpace.compose('test:204', {
      request: { 'http.url': required, 'http.method': required, 'http.headers': required, 'http.body': required },
      response: { 'http.status': required, 'http.headers': required, 'http.body': required },
      stages: [gatewayHttpBaseSpace.stage.terminal({
        name: 'test:204',
        response: { 'http.status': required, 'http.headers': required, 'http.body': required },
        execute: async () => ({
          'http.status': 204,
          'http.headers': [],
          'http.body': textEncoder.encode('must-be-stripped'),
        }),
      })],
    }));

    const app204 = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: noContentEntry,
      resolveBindings: () => env.bindings,
      waitUntil: () => p => { bg.push(p); },
      serviceOverrides: () => ({ externalResourceFetcher: async () => new Response(null, { status: 404 }) }),
    }));
    const res204 = await app204.request('http://localhost/v1/test', { method: 'GET' });
    expect(res204.status).toBe(204);
    expect(await res204.text()).toBe('');

    const panicEntry = compile(gatewayHttpBaseSpace.compose('test:panic', {
      request: { 'http.url': required, 'http.method': required, 'http.headers': required, 'http.body': required },
      response: { 'http.status': required, 'http.headers': required, 'http.body': required },
      stages: [gatewayHttpBaseSpace.stage.terminal({
        name: 'test:panic',
        response: { 'http.status': required, 'http.headers': required, 'http.body': required },
        execute: async () => {
          throw new Error('pre-header boom');
        },
      })],
    }));

    const defaultPanicApp = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: panicEntry,
      resolveBindings: () => env.bindings,
      waitUntil: () => p => { bg.push(p); },
      serviceOverrides: () => ({ externalResourceFetcher: async () => new Response(null, { status: 404 }) }),
    }));
    const defaultRes = await defaultPanicApp.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(defaultRes.status).toBe(502);
    const defaultJson = await defaultRes.json() as { error: { message: string } };
    expect(defaultJson.error.message).toContain('pre-header boom');

    const geminiPanicApp = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry: panicEntry,
      resolveBindings: () => env.bindings,
      panicResponse: error => Response.json({ error: { code: 500, message: String(error) } }, { status: 500 }),
      waitUntil: () => p => { bg.push(p); },
      serviceOverrides: () => ({ externalResourceFetcher: async () => new Response(null, { status: 404 }) }),
    }));
    const geminiRes = await geminiPanicApp.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(geminiRes.status).toBe(500);
    await Promise.allSettled(bg);
  });

  it('surfaces dump archive write failures to waitUntil and the host log sink', async () => {
    const env = createTestPipelineEnv();
    const putFailure = new Error('disk full');
    env.dumpStubs.failOn('put', putFailure);
    const bg: Promise<unknown>[] = [];
    const logs: LogEntry[] = [];

    const entry = compile(gatewayHttpBaseSpace.compose('test:ok', {
      request: { 'http.url': required, 'http.method': required, 'http.headers': required, 'http.body': required },
      response: { 'http.status': required, 'http.headers': required, 'http.body': required },
      stages: [gatewayHttpBaseSpace.stage.terminal({
        name: 'test:ok',
        response: { 'http.status': required, 'http.headers': required, 'http.body': required },
        execute: async () => ({
          'http.status': 200,
          'http.headers': [],
          'http.body': textEncoder.encode('ok'),
        }),
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry,
      resolveBindings: () => env.bindings,
      waitUntil: () => p => { bg.push(p); },
      onLog: entryLog => { logs.push(entryLog); },
      serviceOverrides: () => ({ externalResourceFetcher: async () => new Response(null, { status: 404 }) }),
    }));

    const res = await app.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    expect(res.status).toBe(200);
    const settled = await Promise.allSettled(bg);
    expect(settled.some(r => r.status === 'rejected' && r.reason === putFailure)).toBe(true);
    expect(logs.some(entryLog => entryLog.level === 'error' && entryLog.error === putFailure)).toBe(true);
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
      const wrapped = dump.http.wrapFetcher(
        async () => new Response('{"upstream":true}', { status: 500, headers: { 'content-type': 'application/json' } }),
        'up_1',
      );
      await (await wrapped('https://upstream.test/v1/responses', { method: 'POST', body: textEncoder.encode('{}') })).text();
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

    const entry = compile(gatewayHttpBaseSpace.compose('test:stream-err', {
      request: { 'http.url': required, 'http.method': required, 'http.headers': required, 'http.body': required },
      response: { 'http.status': required, 'http.headers': required, 'http.body': required },
      stages: [gatewayHttpBaseSpace.stage.terminal({
        name: 'test:stream-err',
        response: { 'http.status': required, 'http.headers': required, 'http.body': required },
        execute: async (_req, scope) => {
          const stream = createStream(scope, () => (async function* () {
            yield ok(textEncoder.encode('part-1'));
            yield err({ kind: 'stream' as const, message: 'broken pipe' });
          })());
          return {
            'http.status': 200,
            'http.headers': [['content-type', 'text/plain']],
            'http.body': stream,
          };
        },
      })],
    }));

    const app = mountAuthedTestRoute(c => servePipelineHttp(c, {
      entry,
      resolveBindings: () => env.bindings,
      waitUntil: () => p => { bg.push(p); },
      serviceOverrides: () => ({ externalResourceFetcher: async () => new Response(null, { status: 404 }) }),
    }));

    const res = await app.request('http://localhost/v1/test', { method: 'POST', body: '{}' });
    await expect(res.text()).rejects.toThrow('broken pipe');
    await Promise.allSettled(bg);
    expect(env.dumpStubs.stored[0]?.record.meta.error).toMatchObject({ kind: 'failed', reason: 'broken pipe' });
  });
});
