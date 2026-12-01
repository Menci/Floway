import { expect, test } from 'vitest';

import { installDumpStubs } from './test-fixtures.ts';
import { DumpAccumulator } from '../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../src/dump/registry.ts';
import { initRepo } from '../../src/repo/index.ts';
import type { ApiKey } from '../../src/repo/types.ts';
import { InMemoryRepo } from '../repo/memory.ts';
import { saveUpstreamForTest } from '../repo/upstreams.ts';
import { buildCustomUpstreamRecord } from '../test-utils/app.ts';

const buildApiKey = (overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_dump_acc_test',
  userId: 1,
  name: 'test',
  key: 'sk-test',
  serverSecret: '00'.repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
  openaiResponsesRetentionSeconds: 0,
  ...overrides,
});

const makeSnapshot = (path = '/v1/chat/completions') => ({
  method: 'POST',
  path,
  headers: [['content-type', 'application/json']] as Array<[string, string]>,
  bodyByteLength: 2,
  streamError: null,
});

test('DumpAccumulator stamps TTFT on a streamed record when first token arrived', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const scheduler = (p: Promise<unknown>) => { tasks.push(p); };

  const attempt = { upstreamCallStartedAt: 100, firstOutputTokenAt: 250 };
  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    scheduler,
    true,
    attempt,
    repo,
  );

  dump.finalize(200, []);
  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.ttftMs).toBe(150);
});

test('DumpAccumulator leaves TTFT absent on a non-streaming record', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const scheduler = (p: Promise<unknown>) => { tasks.push(p); };

  const attempt = { upstreamCallStartedAt: 100, firstOutputTokenAt: 250 };
  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    scheduler,
    false,
    attempt,
    repo,
  );

  dump.finalize(200, []);
  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.ttftMs).toBeNull();
});

test('DumpAccumulator still persists and publishes when metadata promise rejects after a stream panic', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id: 'up_panic', name: 'Panic Upstream' }));
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const scheduler = (p: Promise<unknown>) => { tasks.push(p); };

  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    scheduler,
    true,
    undefined,
    repo,
  );

  dump.selectCandidate({ upstream: { id: 'up_panic' }, model: { id: 'gpt-5' }, targetApi: 'openaiChatCompletions' });
  dump.failed(new Error('mid-stream panic'));

  const rejectedMetadata = Promise.reject(new Error('usage deferred rejected'));
  const wrapped = dump.finalize(new Response('data: partial\n\n', { status: 200 }), rejectedMetadata);
  expect(await wrapped.text()).toBe('data: partial\n\n');
  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(1);
  expect(stubs.published).toHaveLength(1);
  const meta = stubs.stored[0]!.record.meta;
  expect(meta.model).toBe('gpt-5');
  expect(meta.upstream).toMatchObject({ id: 'up_panic', name: 'Panic Upstream' });
  expect(meta.targetApi).toBe('openaiChatCompletions');
  // Pre-existing failed error is preserved rather than overwritten by the deferred rejection.
  expect(meta.error).toEqual({ kind: 'failed', reason: 'mid-stream panic' });
});

test('DumpAccumulator derives record.response.upstream offline for translated SSE turns and omits it on native turns', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id: 'up_translated', name: 'Translated Upstream' }));
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const scheduler = (p: Promise<unknown>) => { tasks.push(p); };

  const translatedDump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot('/v1/messages'),
    new Uint8Array([123, 125]),
    Date.now(),
    scheduler,
    true,
    undefined,
    repo,
  );
  const sseBody = [
    'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"gpt-5","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  const fetcher = translatedDump.http.wrapFetcher(
    async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'up_translated',
  );
  const upstreamResponse = await fetcher('https://custom.example.com/v1/chat/completions', { method: 'POST' });
  await upstreamResponse.text();

  translatedDump.selectCandidate({
    upstream: { id: 'up_translated' },
    model: { id: 'gpt-5' },
    targetApi: 'openaiChatCompletions',
  });
  translatedDump.finalize(200, [['content-type', 'text/event-stream']]);
  await Promise.all(tasks.splice(0));

  const nativeDump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot('/v1/chat/completions'),
    new Uint8Array([123, 125]),
    Date.now(),
    scheduler,
    true,
    undefined,
    repo,
  );
  const nativeFetcher = nativeDump.http.wrapFetcher(
    async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    'up_translated',
  );
  await (await nativeFetcher('https://custom.example.com/v1/chat/completions', { method: 'POST' })).text();
  nativeDump.selectCandidate({ upstream: { id: 'up_translated' }, model: { id: 'gpt-5' } });
  nativeDump.finalize(200, [['content-type', 'text/event-stream']]);

  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(2);
  const translatedRecord = stubs.stored[0]!.record;
  expect(translatedRecord.meta.targetApi).toBe('openaiChatCompletions');
  expect(translatedRecord.response.upstream).toBeDefined();
  expect(translatedRecord.response.upstream?.status).toBe(200);
  expect(translatedRecord.response.upstream?.body.type).toBe('stream');
  if (translatedRecord.response.upstream?.body.type === 'stream') {
    const events = translatedRecord.response.upstream.body.events;
    expect(events).toHaveLength(2);
    expect(events[0]!.frame.type).toBe('event');
    expect(events[1]!.frame.type).toBe('done');
  }

  const nativeRecord = stubs.stored[1]!.record;
  expect(nativeRecord.meta.targetApi).toBeNull();
  expect(nativeRecord.response.upstream).toBeUndefined();
});

test('DumpAccumulator derives byte upstream body for translated non-2xx responses', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const scheduler = (p: Promise<unknown>) => { tasks.push(p); };

  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot('/v1/chat/completions'),
    new Uint8Array([123, 125]),
    Date.now(),
    scheduler,
    false,
    undefined,
    repo,
  );
  const fetcher = dump.http.wrapFetcher(
    async () => new Response('{"error":"rate_limited"}', { status: 429, headers: { 'content-type': 'application/json' } }),
    'up_err',
  );
  await (await fetcher('https://anthropic.example/v1/messages', { method: 'POST' })).text();
  dump.selectCandidate({ upstream: { id: 'up_err' }, model: { id: 'claude' }, targetApi: 'anthropicMessages' });
  dump.error('upstream', 'up_err');
  dump.finalize(429, [['content-type', 'application/json']]);

  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(1);
  const upstream = stubs.stored[0]!.record.response.upstream;
  expect(upstream?.status).toBe(429);
  expect(upstream?.body.type).toBe('bytes');
  if (upstream?.body.type === 'bytes') {
    expect(new TextDecoder().decode(upstream.body.body)).toBe('{"error":"rate_limited"}');
  }
});

test('DumpAccumulator accumulates token usage across multiple billable rounds', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const scheduler = (p: Promise<unknown>) => { tasks.push(p); };

  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    scheduler,
    false,
    undefined,
    repo,
  );
  dump.addUsage({ input: 100, input_cache_read: 50, input_cache_write: 10, output: 20 });
  dump.addUsage({ input: 200, input_cache_write_1h: 5, input_image: 15, output: 30, output_image: 8 });
  dump.finalize(200, []);

  await Promise.all(tasks);

  expect(stubs.stored[0]!.record.meta.inputTokens).toBe(380);
  expect(stubs.stored[0]!.record.meta.outputTokens).toBe(58);
});

test('DumpAccumulator propagates storage and broker failures to the background scheduler', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  const storageError = new Error('disk full');
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  stubs.failOn('put', storageError);

  const tasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    p => { tasks.push(p); },
    false,
    undefined,
    repo,
  );
  dump.finalize(200, []);

  expect(tasks).toHaveLength(1);
  await expect(tasks[0]).rejects.toBe(storageError);
});

test('DumpAccumulator records client cancellation instead of complete when canceled mid-pull', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    p => { tasks.push(p); },
    true,
    undefined,
    repo,
  );

  const pullStarted = Promise.withResolvers<void>();
  const upstreamStream = new ReadableStream<Uint8Array>({
    pull() {
      pullStarted.resolve();
      return new Promise(() => {});
    },
  });
  const wrapped = dump.finalize(new Response(upstreamStream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  }));

  const clientReader = wrapped.body!.getReader();
  const pendingRead = clientReader.read();
  await pullStarted.promise;

  await clientReader.cancel('client disconnected');
  await pendingRead;
  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(1);
  const record = stubs.stored[0]!.record;
  expect(record.capture?.response?.complete).toBe(false);
  expect(record.capture?.response?.error).toBe('client disconnected');
  expect(record.meta.error).toEqual({ kind: 'failed', reason: 'client disconnected' });
});

test('DumpAccumulator rejects immediately without hanging when finalizing an already-errored stream', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    p => { tasks.push(p); },
    true,
    undefined,
    repo,
  );

  const err = new Error('stream errored before pull');
  const alreadyErroredStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(err);
    },
  });

  const wrapped = dump.finalize(new Response(alreadyErroredStream, { status: 200 }));
  await expect(wrapped.text()).rejects.toBe(err);
  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(1);
  const record = stubs.stored[0]!.record;
  expect(record.capture?.response?.complete).toBe(false);
  expect(record.capture?.response?.error).toBe('stream errored before pull');
  expect(record.meta.error).toEqual({ kind: 'failed', reason: 'stream errored before pull' });
});
