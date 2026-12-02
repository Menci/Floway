import { expect, test } from 'vitest';

import { installDumpStubs } from './test-fixtures.ts';
import { DumpAccumulator } from '../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../src/dump/registry.ts';
import type { ApiKey } from '../../src/repo/types.ts';
import { InMemoryRepo } from '../repo/memory.ts';
import { saveUpstreamForTest } from '../repo/upstreams.ts';
import { eventFrame } from '@floway-dev/protocols/common';
import type { UpstreamRecord } from '@floway-dev/upstream';

const customUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up-1',
  kind: 'custom',
  name: 'Primary',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { baseUrl: 'https://custom.test', apiKey: '', endpoints: {}, ingressHeadersRules: [] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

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

const makeSnapshot = (method = 'POST') => ({
  method,
  path: '/v1/chat/completions',
  headers: [['content-type', 'application/json']] as ReadonlyArray<readonly [string, string]>,
  bodyByteLength: 2,
  streamError: null,
});

test('DumpAccumulator stamps TTFT on a streamed record and leaves it null when non-streaming', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();

  const streamed = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  streamed.setWantsStream(true);
  streamed.setTtftMs(150);
  // First-write-wins: later rounds in a multi-round turn must not overwrite round-1 TTFT.
  streamed.setTtftMs(900);
  await streamed.write({ status: 200, headers: [['content-type', 'text/event-stream']] });

  const nonStreamed = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  nonStreamed.setWantsStream(false);
  nonStreamed.setTtftMs(150);
  await nonStreamed.write({ status: 200, headers: [['content-type', 'application/json']] });

  expect(stubs.stored).toHaveLength(2);
  expect(stubs.stored[0]!.record.meta.ttftMs).toBe(150);
  expect(stubs.stored[1]!.record.meta.ttftMs).toBeNull();
});

test('DumpAccumulator derives response.upstream from exchanges.at(-1) and meta.targetApi from selectedCandidate', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();
  await saveUpstreamForTest(repo.upstreams, customUpstreamRecord({ id: 'up-1', name: 'Primary' }));

  const dump = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  dump.setWantsStream(true);
  dump.setSelectedCandidate({ upstreamId: 'up-1', model: 'gpt-4o', targetApi: 'openaiChatCompletions' });

  const sseChunk = JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-4o',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  });
  const fetcher = dump.http.wrapFetcher(
    async () => new Response(`data: ${sseChunk}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    'up-1',
  );
  const upstreamRes = await fetcher('https://upstream.test/v1/chat/completions', { method: 'POST', body: '{}' });
  await upstreamRes.text();

  dump.clientFrame(eventFrame({ type: 'message_start' }));
  dump.recordResponseBodyChunk(new TextEncoder().encode('event: message_start\ndata: {}\n\n'));
  dump.setMetadataPromise(Promise.resolve().then(() => {
    dump.setUsage(
      { model: 'gpt-4o', upstream: 'up-1', modelKey: 'gpt-4o', pricing: null },
      { input: 10, output: 5 },
    );
  }));

  await dump.write({ status: 200, headers: [['content-type', 'text/event-stream']] });

  expect(stubs.stored).toHaveLength(1);
  const stored = stubs.stored[0]!.record;
  expect(stored.meta.targetApi).toBe('openaiChatCompletions');
  expect(stored.meta.upstream).toMatchObject({ id: 'up-1', name: 'Primary', kind: 'custom' });
  expect(stored.meta.inputTokens).toBe(10);
  expect(stored.meta.outputTokens).toBe(5);
  expect(stored.response.body.type).toBe('stream');
  expect(stored.response.upstream).toMatchObject({
    status: 200,
    body: {
      type: 'stream',
      events: [
        expect.objectContaining({ frame: expect.objectContaining({ type: 'event' }) }),
        expect.objectContaining({ frame: expect.objectContaining({ type: 'done' }) }),
      ],
    },
  });
});

test('DumpAccumulator derives non-JSON upstream error bytes and rejects write on storage failure', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();

  const dump = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  dump.setSelectedCandidate({ upstreamId: 'up-err', model: 'gpt-4o', targetApi: 'openaiChatCompletions' });
  const fetcher = dump.http.wrapFetcher(
    async () => new Response('upstream gateway timeout', { status: 504, headers: { 'content-type': 'text/plain' } }),
    'up-err',
  );
  const res = await fetcher('https://upstream.test/v1/chat/completions', { method: 'POST', body: '{}' });
  await res.text();
  dump.error('upstream', 'up-err');
  await dump.write({ status: 504, headers: [['content-type', 'application/json']] });

  expect(stubs.stored[0]!.record.response.upstream).toMatchObject({
    status: 504,
    body: { type: 'bytes' },
  });

  // Storage failure rejects with the original error rather than swallowing it.
  const storeFailure = new Error('disk full');
  initDumpStore({
    ...stubs.store,
    put: async () => { throw storeFailure; },
  });
  const failingDump = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  await expect(failingDump.write({ status: 200, headers: [] })).rejects.toBe(storeFailure);
});

test('DumpAccumulator splits OpenAI Responses SSE notification and failed events into individual upstream frames', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();
  await saveUpstreamForTest(repo.upstreams, customUpstreamRecord({ id: 'up-resp', name: 'Responses' }));

  const dump = new DumpAccumulator(buildApiKey(), makeSnapshot(), new Uint8Array([123, 125]), Date.now(), repo);
  dump.setWantsStream(true);
  dump.setSelectedCandidate({ upstreamId: 'up-resp', model: 'gpt-5', targetApi: 'openaiResponses' });

  const sseBody = [
    'event: error',
    'data: {"type":"error","code":"server_error","message":"upstream failed"}',
    '',
    'event: response.failed',
    'data: {"type":"response.failed","response":{"id":"resp_up_1","object":"response","status":"failed","output":[],"error":{"code":"server_error","message":"upstream failed"}}}',
    '',
  ].join('\n');
  const fetcher = dump.http.wrapFetcher(
    async () => new Response(sseBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    'up-resp',
  );
  const res = await fetcher('https://upstream.test/v1/responses', { method: 'POST', body: '{}' });
  await res.text();
  dump.failed('upstream failed');
  await dump.write({ status: 200, headers: [['content-type', 'text/event-stream']] });

  const upstream = stubs.stored[0]!.record.response.upstream;
  expect(upstream?.body.type).toBe('stream');
  if (upstream?.body.type === 'stream') {
    expect(upstream.body.events.map(e => (e.frame.type === 'event' ? (e.frame.event as { type?: string }).type : e.frame.type))).toEqual([
      'error',
      'response.failed',
    ]);
  }
});
