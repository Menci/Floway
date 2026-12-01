import { describe, expect, test } from 'vitest';

import {
  DATA_PLANE_HTTP_ROUTES,
  matchDataPlaneHttpRoute,
} from '../../../src/data-plane/http/routes.ts';
import { executePipelineHttp } from '../../../src/data-plane/http/serve.ts';
import {
  gatewayHttpFacts,
  type GatewayHttpRequestFacts,
  type HttpResponseExit,
  type SelectedCandidate,
  type UsageObservation,
} from '../../../src/data-plane/pipelines/common/facts.ts';
import { DumpAccumulator } from '../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../src/dump/registry.ts';
import { initRepo } from '../../../src/repo/index.ts';
import type { ApiKey } from '../../../src/repo/types.ts';
import { installDumpStubs } from '../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import { saveUpstreamForTest } from '../../repo/upstreams.ts';
import { buildCustomUpstreamRecord } from '../../test-utils/app.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required, secret, type Deferred, type Entry, type Pipeline, type Result, type StageScope } from '@floway-dev/pipeline';
import type { UpstreamModelSnapshot, UpstreamSnapshot } from '@floway-dev/upstream';

const encoder = new TextEncoder();

const buildApiKey = (): ApiKey => ({
  id: 'key_http_serve_test',
  userId: 1,
  name: 'Serve test key',
  key: 'sk-serve-test',
  serverSecret: '22'.repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
  openaiResponsesRetentionSeconds: 0,
});

const baseFacts = (): GatewayHttpRequestFacts => ({
  'http.url': 'https://gateway.test/v1/chat/completions',
  'http.method': 'POST',
  'http.headers': [['content-type', 'application/json']],
  'http.body': encoder.encode('{}'),
  'serve.startedAt': Date.now(),
});

const createDump = (repo: InMemoryRepo, waitTasks: Promise<unknown>[]): DumpAccumulator =>
  new DumpAccumulator(
    buildApiKey(),
    {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: [['content-type', 'application/json']],
      bodyByteLength: 2,
      streamError: null,
    },
    encoder.encode('{}'),
    Date.now(),
    work => { waitTasks.push(work); },
    true,
    undefined,
    repo,
  );

const makeEntry = (
  execute: (
    facts: GatewayHttpRequestFacts,
    scope: StageScope<object>,
  ) => Promise<HttpResponseExit>,
): Entry<GatewayHttpRequestFacts, HttpResponseExit, object> => {
  const { defineStage, compose } = gatewayHttpFacts;
  const stage = defineStage({
    name: 'test.http-serve-stage',
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        usage: optional<Deferred<UsageObservation>>(),
        candidate: optional<SelectedCandidate>(),
      },
    },
    execute: execute as never,
  });
  return asEntry(compose('test.http-serve', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      usage: optional<Deferred<UsageObservation>>(),
      candidate: optional<SelectedCandidate>(),
    },
    stages: [],
    ending: stage,
  }) as unknown as Pipeline<GatewayHttpRequestFacts, HttpResponseExit, object>);
};

describe('servePipelineHttp / executePipelineHttp', () => {
  test('delivers buffered JSON and streaming responses and closes the host cleanly', async () => {
    const jsonEntry = makeEntry(async () => ({
      http: {
        status: 200,
        statusText: 'OK',
        headers: [['content-type', 'application/json'], ['x-trace', 'ok']],
        body: encoder.encode(JSON.stringify({ ok: true })),
      },
    }));

    const waitTasks: Promise<unknown>[] = [];
    const jsonRes = await executePipelineHttp({
      entry: jsonEntry,
      facts: baseFacts(),
      services: {},
      signal: new AbortController().signal,
      waitUntil: work => { waitTasks.push(work); },
      dump: null,
      panicResponse: () => new Response('panic', { status: 500 }),
    });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get('x-trace')).toBe('ok');
    expect(await jsonRes.json()).toEqual({ ok: true });

    let streamClosed = false;
    const streamEntry = makeEntry(async (_facts, scope) => ({
      http: {
        status: 200,
        statusText: 'OK',
        headers: [['content-type', 'text/event-stream']],
        body: scope.createStream<Uint8Array, HttpStreamError>(async function* () {
          try {
            yield { ok: true, value: encoder.encode('data: one\n\n') };
            yield { ok: true, value: encoder.encode('data: two\n\n') };
          } finally {
            streamClosed = true;
          }
        }),
      },
    }));

    const streamRes = await executePipelineHttp({
      entry: streamEntry,
      facts: baseFacts(),
      services: {},
      signal: new AbortController().signal,
      waitUntil: work => { waitTasks.push(work); },
      dump: null,
      panicResponse: () => new Response('panic', { status: 500 }),
    });
    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toBe('data: one\n\ndata: two\n\n');
    expect(streamClosed).toBe(true);
    await Promise.all(waitTasks);
  });

  test.each([204, 205, 304] as const)('enforces null body on HTTP %i including when a stream body was returned', async status => {
    let discarded = false;
    const waitTasks: Promise<unknown>[] = [];
    const entry = makeEntry(async (_facts, scope) => ({
      http: {
        status,
        statusText: '',
        headers: [['x-status', String(status)]],
        body: scope.createStream<Uint8Array, HttpStreamError>(async function* () {
          try {
            yield { ok: true, value: encoder.encode('ignored') };
          } finally {
            discarded = true;
          }
        }),
      },
    }));

    const res = await executePipelineHttp({
      entry,
      facts: baseFacts(),
      services: {},
      signal: new AbortController().signal,
      waitUntil: work => { waitTasks.push(work); },
      dump: null,
      panicResponse: () => new Response('panic', { status: 500 }),
    });
    expect(res.status).toBe(status);
    expect(res.body).toBeNull();
    await Promise.all(waitTasks);
    expect(discarded).toBe(true);
  });

  test('immediately discards cursor, closes host, and finalizes dump when client aborts BEFORE first pull()', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const waitTasks: Promise<unknown>[] = [];
    const dump = createDump(repo, waitTasks);

    const streamCleanedUp = Promise.withResolvers<void>();
    const entry = makeEntry(async (_facts, scope) => ({
      http: {
        status: 200,
        statusText: 'OK',
        headers: [['content-type', 'text/event-stream']],
        body: scope.createStream<Uint8Array, HttpStreamError>(async function* (_producer) {
          try {
            yield { ok: true, value: encoder.encode('data: never-pulled\n\n') };
          } finally {
            streamCleanedUp.resolve();
          }
        }),
      },
    }));

    const clientAbort = new AbortController();
    const response = await executePipelineHttp({
      entry,
      facts: baseFacts(),
      services: {},
      signal: clientAbort.signal,
      waitUntil: work => { waitTasks.push(work); },
      dump,
      panicResponse: () => new Response('panic', { status: 500 }),
    });

    expect(response.status).toBe(200);
    // Deliberately never read or cancel response.body before aborting the client signal.
    clientAbort.abort(new Error('client disconnected before pull'));

    await streamCleanedUp.promise;
    // Wait until dump task is scheduled and finishes.
    await new Promise(resolve => setTimeout(resolve, 10));
    await Promise.all(waitTasks);

    expect(stubs.stored).toHaveLength(1);
    const record = stubs.stored[0]!.record;
    expect(record.capture?.response?.complete).toBe(false);
    expect(record.meta.error).toEqual({
      kind: 'failed',
      reason: 'client disconnected before pull',
    });
  });

  test('renders required pre-header panicResponse for every protocol dialect including Gemini HTTP 500 INTERNAL', async () => {
    for (const route of DATA_PLANE_HTTP_ROUTES) {
      expect(typeof route.panicResponse).toBe('function');
    }

    const boom = new Error('pre-header explosion');
    const panicEntry = makeEntry(async () => {
      throw boom;
    });

    const runPanic = async (url: string): Promise<Response> => {
      const route = matchDataPlaneHttpRoute('POST', url);
      expect(route).toBeDefined();
      return await executePipelineHttp({
        entry: panicEntry,
        facts: { ...baseFacts(), 'http.url': url },
        services: {},
        signal: new AbortController().signal,
        waitUntil: () => {},
        dump: null,
        panicResponse: route!.panicResponse,
      });
    };

    const openaiRes = await runPanic('https://gateway.test/v1/chat/completions');
    expect(openaiRes.status).toBe(502);
    const openaiBody = await openaiRes.json() as { error: { type: string; message: string; provider_specific_fields: { stack?: string } } };
    expect(openaiBody.error.type).toBe('internal_error');
    expect(openaiBody.error.message).toBe('pre-header explosion');
    expect(openaiBody.error.provider_specific_fields.stack).toContain('pre-header explosion');

    const anthropicRes = await runPanic('https://gateway.test/v1/messages');
    expect(anthropicRes.status).toBe(502);
    const anthropicBody = await anthropicRes.json() as { type: string; error: { type: string; message: string; provider_specific_fields: { stack?: string } } };
    expect(anthropicBody.type).toBe('error');
    expect(anthropicBody.error.type).toBe('internal_error');
    expect(anthropicBody.error.message).toBe('pre-header explosion');
    expect(anthropicBody.error.provider_specific_fields.stack).toContain('pre-header explosion');

    const geminiRes = await runPanic('https://gateway.test/v1beta/models/gemini-2.5-pro:generateContent');
    expect(geminiRes.status).toBe(500);
    const geminiBody = await geminiRes.json() as { error: { code: number; status: string; message: string; details: unknown[] } };
    expect(geminiBody.error.code).toBe(500);
    expect(geminiBody.error.status).toBe('INTERNAL');
    expect(geminiBody.error.message).toBe('pre-header explosion');

    const geminiCountRes = await runPanic('https://gateway.test/v1beta/models/gemini-2.5-pro:countTokens');
    expect(geminiCountRes.status).toBe(500);
    const geminiCountBody = await geminiCountRes.json() as { error: { code: number; status: string } };
    expect(geminiCountBody.error.code).toBe(500);
    expect(geminiCountBody.error.status).toBe('INTERNAL');

    const rerankRes = await runPanic('https://gateway.test/v2/rerank');
    expect(rerankRes.status).toBe(502);
    const rerankBody = await rerankRes.json() as { error: { type: string; message: string; stack?: string } };
    expect(rerankBody.error.type).toBe('internal_error');
    expect(rerankBody.error.message).toBe('pre-header explosion');
    expect(rerankBody.error.stack).toContain('pre-header explosion');

    const decisionRes = await runPanic('https://gateway.test/v1/decisions');
    expect(decisionRes.status).toBe(502);
    const decisionBody = await decisionRes.json() as { error: { type: string; message: string } };
    expect(decisionBody.error.type).toBe('internal_error');
    expect(decisionBody.error.message).toBe('pre-header explosion');

    const alphaRes = await runPanic('https://gateway.test/v1/alpha/search');
    expect(alphaRes.status).toBe(500);
    const alphaBody = await alphaRes.json() as { error: { type: string; message: string } };
    expect(alphaBody.error.type).toBe('internal_error');
    expect(alphaBody.error.message).toBe('pre-header explosion');
  });

  test('does not drop the dump when usage deferred rejects while still surfacing the rejection to waitUntil', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id: 'up_usage_fail', name: 'Usage Fail' }));
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);

    const backgroundTasks: Promise<unknown>[] = [];
    const backgroundRejections: unknown[] = [];
    const waitUntil = (work: Promise<unknown>): void => {
      backgroundTasks.push(
        Promise.resolve(work).catch(error => {
          backgroundRejections.push(error);
        }),
      );
    };
    const dump = new DumpAccumulator(
      buildApiKey(),
      {
        method: 'POST',
        path: '/v1/chat/completions',
        headers: [['content-type', 'application/json']],
        bodyByteLength: 2,
        streamError: null,
      },
      encoder.encode('{}'),
      Date.now(),
      waitUntil,
      false,
      undefined,
      repo,
    );

    const usagePanic = new Error('usage calculation panicked');
    const candidate: SelectedCandidate = {
      upstream: { id: 'up_usage_fail', kind: 'custom' } as UpstreamSnapshot,
      model: { id: 'gpt-5', upstreamModelId: 'gpt-5' } as UpstreamModelSnapshot,
    };

    const entry = makeEntry(async (_facts, scope) => {
      const usage = scope.createDeferred<UsageObservation>(async () => {
        throw usagePanic;
      });
      return {
        http: {
          status: 200,
          statusText: 'OK',
          headers: [['content-type', 'application/json']],
          body: encoder.encode(JSON.stringify({ id: 'ok' })),
        },
        candidate,
        usage,
      };
    });

    const response = await executePipelineHttp({
      entry,
      facts: baseFacts(),
      services: {},
      signal: new AbortController().signal,
      waitUntil,
      dump,
      panicResponse: () => new Response('panic', { status: 500 }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'ok' });
    await Promise.all(backgroundTasks);

    // Rejection surfaced to waitUntil independently of dump recording.
    expect(backgroundRejections).toContain(usagePanic);
    // Dump record still persisted with candidate identity and error metadata.
    expect(stubs.stored).toHaveLength(1);
    const meta = stubs.stored[0]!.record.meta;
    expect(meta.model).toBe('gpt-5');
    expect(meta.upstream).toMatchObject({ id: 'up_usage_fail', name: 'Usage Fail' });
    expect(meta.error).toEqual({ kind: 'failed', reason: 'usage calculation panicked' });
  });

  test('streams non-abort HttpStreamError through ReadableStream error path', async () => {
    const transportFailure = new Error('socket reset mid-stream');
    const entry = makeEntry(async (_facts, scope) => ({
      http: {
        status: 200,
        statusText: 'OK',
        headers: [['content-type', 'text/event-stream']],
        body: scope.createStream<Uint8Array, HttpStreamError>(async function* (): AsyncGenerator<Result<Uint8Array, HttpStreamError>> {
          yield { ok: true, value: encoder.encode('data: chunk\n\n') };
          yield { ok: false, error: { kind: 'transport', cause: transportFailure } };
        }),
      },
    }));

    const response = await executePipelineHttp({
      entry,
      facts: baseFacts(),
      services: {},
      signal: new AbortController().signal,
      waitUntil: () => {},
      dump: null,
      panicResponse: () => new Response('panic', { status: 500 }),
    });

    await expect(response.text()).rejects.toBe(transportFailure);
  });

  test('aborts call signal on stream native done so discarded inner streams exit cleanly', async () => {
    const innerAborted = Promise.withResolvers<boolean>();
    const waitTasks: Promise<unknown>[] = [];

    const entry = makeEntry(async (_facts, scope) => {
      const inner = scope.createStream<Uint8Array, HttpStreamError>(async function* (producer) {
        try {
          yield { ok: true, value: encoder.encode('first') };
          await new Promise<void>(resolve => {
            if (producer.signal.aborted) {
              resolve();
              return;
            }
            producer.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        } finally {
          innerAborted.resolve(producer.signal.aborted);
        }
      });

      const body = scope.wrapStream<Uint8Array, HttpStreamError, Uint8Array, HttpStreamError>(
        inner,
        async function* (source, producer) {
          const cursor = producer.read(source);
          const first = await cursor.next();
          if (!first.done && first.value.ok) {
            yield first.value;
          }
          // Discard the still-open inner stream and return native done.
          cursor.discard();
        },
      );

      return {
        http: {
          status: 200,
          statusText: 'OK',
          headers: [['content-type', 'text/event-stream']],
          body,
        },
      };
    });

    const response = await executePipelineHttp({
      entry,
      facts: baseFacts(),
      services: {},
      signal: new AbortController().signal,
      waitUntil: work => { waitTasks.push(Promise.resolve(work)); },
      dump: null,
      panicResponse: () => new Response('panic', { status: 500 }),
    });

    expect(await response.text()).toBe('first');
    expect(await innerAborted.promise).toBe(true);
    await Promise.all(waitTasks);
  });

  test('cleans up host, discards unread stream, finalizes dump, and returns panicResponse on Secret response header', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const waitTasks: Promise<unknown>[] = [];
    const dump = createDump(repo, waitTasks);

    let streamCleanedUp = false;
    const entry = makeEntry(async (_facts, scope) => ({
      http: {
        status: 200,
        statusText: 'OK',
        headers: [['x-leaked', secret('top-secret-token')]],
        body: scope.createStream<Uint8Array, HttpStreamError>(async function* (producer) {
          try {
            await new Promise<void>(resolve => {
              if (producer.signal.aborted) resolve();
              else producer.signal.addEventListener('abort', () => resolve(), { once: true });
            });
          } finally {
            streamCleanedUp = true;
          }
        }),
      },
    }));

    const route = matchDataPlaneHttpRoute('POST', 'https://gateway.test/v1/chat/completions')!;
    const response = await executePipelineHttp({
      entry,
      facts: baseFacts(),
      services: {},
      signal: new AbortController().signal,
      waitUntil: work => { waitTasks.push(Promise.resolve(work)); },
      dump,
      panicResponse: route.panicResponse,
    });

    expect(response.status).toBe(502);
    const payload = await response.json() as { error: { type: string; message: string } };
    expect(payload.error.type).toBe('internal_error');
    expect(payload.error.message).toContain('Secret');

    await Promise.all(waitTasks);
    expect(streamCleanedUp).toBe(true);
    expect(stubs.stored).toHaveLength(1);
    expect(stubs.stored[0]!.record.meta.status).toBe(502);
    expect(stubs.stored[0]!.record.meta.error).toEqual({
      kind: 'failed',
      reason: 'HTTP response header x-leaked contains a Secret',
    });
  });

  test('cleans up host, discards stream cursor, finalizes dump, and returns panicResponse on invalid streaming status', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const waitTasks: Promise<unknown>[] = [];
    const dump = createDump(repo, waitTasks);

    let streamCleanedUp = false;
    const entry = makeEntry(async (_facts, scope) => ({
      http: {
        status: 999,
        statusText: 'Invalid',
        headers: [['content-type', 'text/event-stream']],
        body: scope.createStream<Uint8Array, HttpStreamError>(async function* (producer) {
          try {
            await new Promise<void>(resolve => {
              if (producer.signal.aborted) resolve();
              else producer.signal.addEventListener('abort', () => resolve(), { once: true });
            });
          } finally {
            streamCleanedUp = true;
          }
        }),
      },
    }));

    const route = matchDataPlaneHttpRoute('POST', 'https://gateway.test/v1/messages')!;
    const response = await executePipelineHttp({
      entry,
      facts: baseFacts(),
      services: {},
      signal: new AbortController().signal,
      waitUntil: work => { waitTasks.push(Promise.resolve(work)); },
      dump,
      panicResponse: route.panicResponse,
    });

    expect(response.status).toBe(502);
    const payload = await response.json() as { type: string; error: { type: string; message: string } };
    expect(payload.type).toBe('error');
    expect(payload.error.type).toBe('internal_error');

    await Promise.all(waitTasks);
    expect(streamCleanedUp).toBe(true);
    expect(stubs.stored).toHaveLength(1);
    expect(stubs.stored[0]!.record.meta.status).toBe(502);
    expect(stubs.stored[0]!.record.meta.error?.kind).toBe('failed');
  });

  test('renders panicResponse and preserves panic reason in dump even when signal is already aborted', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const waitTasks: Promise<unknown>[] = [];

    const route = matchDataPlaneHttpRoute('POST', 'https://gateway.test/v1beta/models/gemini-2.5-pro:generateContent')!;

    // 1. Pre-header panic thrown after client abort.
    const dumpPre = createDump(repo, waitTasks);
    const preAbort = new AbortController();
    preAbort.abort(new Error('client cancelled'));
    const prePanicEntry = makeEntry(async () => {
      throw new Error('bug thrown after abort');
    });

    const preResponse = await executePipelineHttp({
      entry: prePanicEntry,
      facts: baseFacts(),
      services: {},
      signal: preAbort.signal,
      waitUntil: work => { waitTasks.push(Promise.resolve(work)); },
      dump: dumpPre,
      panicResponse: route.panicResponse,
    });

    expect(preResponse.status).toBe(500);
    const prePayload = await preResponse.json() as { error: { code: number; status: string; message: string } };
    expect(prePayload.error.status).toBe('INTERNAL');
    expect(prePayload.error.message).toBe('bug thrown after abort');

    // 2. Post-answer pre-header panic (e.g. Secret response header) after client abort.
    const dumpPost = createDump(repo, waitTasks);
    const postAbort = new AbortController();
    postAbort.abort(new Error('client cancelled'));
    const postPanicEntry = makeEntry(async () => ({
      http: {
        status: 200,
        statusText: 'OK',
        headers: [['x-leaked', secret('secret-after-abort')]],
        body: encoder.encode('{}'),
      },
    }));

    const postResponse = await executePipelineHttp({
      entry: postPanicEntry,
      facts: baseFacts(),
      services: {},
      signal: postAbort.signal,
      waitUntil: work => { waitTasks.push(Promise.resolve(work)); },
      dump: dumpPost,
      panicResponse: route.panicResponse,
    });

    expect(postResponse.status).toBe(500);
    const postPayload = await postResponse.json() as { error: { code: number; status: string; message: string } };
    expect(postPayload.error.status).toBe('INTERNAL');
    expect(postPayload.error.message).toContain('Secret');

    await Promise.all(waitTasks);
    expect(stubs.stored).toHaveLength(2);
    expect(stubs.stored[0]!.record.meta.error).toEqual({
      kind: 'failed',
      reason: 'bug thrown after abort',
    });
    expect(stubs.stored[1]!.record.meta.error).toEqual({
      kind: 'failed',
      reason: 'HTTP response header x-leaked contains a Secret',
    });
  });
});
