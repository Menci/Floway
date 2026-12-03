import { expect, test } from 'vitest';

import { installDumpStubs } from './test-fixtures.ts';
import { DumpAccumulator, type DumpApiKeyMeta } from '../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../src/dump/registry.ts';
import { InMemoryRepo } from '../repo/memory.ts';
import { saveUpstreamForTest } from '../repo/upstreams.ts';
import type { UpstreamRecord } from '@floway-dev/upstream';

const buildCustomUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_custom',
  kind: 'custom',
  name: 'Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00Z',
  updatedAt: '2026-06-01T00:00:00Z',
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
  state: null,
  ...overrides,
});

const buildApiKey = (overrides: Partial<DumpApiKeyMeta> = {}): DumpApiKeyMeta => ({
  id: 'key_dump_acc_test',
  dumpRetentionSeconds: 3600,
  ...overrides,
});

const makeSnapshot = () => ({
  method: 'POST',
  path: '/v1/chat/completions',
  headers: [['content-type', 'application/json']] as ReadonlyArray<readonly [string, string]>,
  bodyByteLength: 2,
  streamError: null,
});

test('DumpAccumulator stamps TTFT on a streamed record when setTtftMs was called', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();

  const dump = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  dump.setWantsStream(true);
  dump.setTtftMs(150);

  await dump.write({ status: 200, headers: [] });

  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.ttftMs).toBe(150);
  expect(stubs.stored[0]!.record.meta.error).toBeNull();
});

test('DumpAccumulator leaves TTFT null on a non-streaming record', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();

  const dump = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  dump.setWantsStream(false);
  dump.setTtftMs(150);

  await dump.write({ status: 200, headers: [] });

  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.ttftMs).toBeNull();
});

test('DumpAccumulator derives response.upstream from last exchange and keeps complete: true on early [DONE] teardown', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id: 'up_primary', name: 'Primary' }));

  const dump = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  dump.setWantsStream(true);

  const openKeepAlive = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        'data: {"id":"cmpl_1","object":"chat.completion.chunk","created":1,"model":"gpt-5","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      ));
    },
  });
  const fetcher = dump.http.wrapFetcher(
    async () => new Response(openKeepAlive, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'x-upstream-trace': 'abc' },
    }),
    'up_primary',
  );
  const response = await fetcher('https://upstream.test/v1/chat/completions', {
    method: 'POST',
    body: new TextEncoder().encode('{}'),
  });
  const reader = response.body!.getReader();
  await reader.read();

  dump.setSelectedCandidate({
    upstreamId: 'up_primary',
    model: 'gpt-5',
    targetApi: 'openaiChatCompletions',
  });

  // Teardown cancel on the open keep-alive socket after [DONE] paired with
  // explicit `dump.http.markComplete()` keeps the exchange capture complete: true.
  await reader.cancel(new DOMException('aborted', 'AbortError'));
  dump.http.markComplete();
  await dump.write({ status: 200, headers: [['content-type', 'text/event-stream']] });

  expect(stubs.stored).toHaveLength(1);
  const record = stubs.stored[0]!.record;
  expect(record.meta.targetApi).toBe('openaiChatCompletions');
  expect(record.meta.upstream).toMatchObject({ id: 'up_primary', name: 'Primary', kind: 'custom' });
  expect(record.response.upstream?.status).toBe(200);
  expect(record.response.upstream?.headers).toContainEqual(['x-upstream-trace', 'abc']);
  expect(record.response.upstream?.body.type).toBe('stream');
  expect(record.capture?.exchanges[0]?.response?.complete).toBe(true);
  expect(record.capture?.exchanges[0]?.response?.error).toBeNull();
});

test('DumpAccumulator.write does not overwrite incomplete aborted captures when markComplete was not called', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({ id: 'up_aborted', name: 'Aborted' }));

  const dump = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  dump.setWantsStream(true);

  const partial = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"partial":true}\n\n'));
    },
  });
  const fetcher = dump.http.wrapFetcher(
    async () => new Response(partial, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    'up_aborted',
  );
  const response = await fetcher('https://upstream.test/v1/chat/completions', {
    method: 'POST',
    body: new TextEncoder().encode('{}'),
  });
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel(new DOMException('client aborted', 'AbortError'));

  await dump.write({ status: 200, headers: [['content-type', 'text/event-stream']] });
  expect(stubs.stored).toHaveLength(1);
  const record = stubs.stored[0]!.record;
  expect(record.capture?.exchanges[0]?.response?.complete).toBe(false);
  expect(record.capture?.exchanges[0]?.response?.error).toContain('client aborted');
});

test('DumpAccumulator.write rejects when storage fails instead of swallowing errors', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  stubs.failOn('put', new Error('storage full'));
  const repo = new InMemoryRepo();

  const dump = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  await expect(dump.write({ status: 200, headers: [] })).rejects.toThrow('storage full');
});
