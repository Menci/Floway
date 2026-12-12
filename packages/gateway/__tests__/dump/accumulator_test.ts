import { expect, test } from 'vitest';

import { installDumpStubs } from './test-fixtures.ts';
import { DumpAccumulator } from '../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../src/dump/registry.ts';
import type { ApiKey } from '../../src/repo/types.ts';
import { InMemoryRepo } from '../repo/memory.ts';
import { saveUpstreamForTest } from '../repo/upstreams.ts';
import type { UpstreamRecord } from '@floway-dev/upstream';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const buildApiKey = (overrides: Partial<ApiKey> = {}): ApiKey => ({
  id: 'key_dump_acc_test',
  userId: 1,
  name: 'test',
  key: 'sk-test',
  serverSecret: '00'.repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  enabled: true,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: 3600,
  openaiResponsesRetentionSeconds: 0,
  ...overrides,
});

const makeSnapshot = () => ({
  method: 'POST',
  path: '/v1/chat/completions',
  headers: [['content-type', 'application/json']] as Array<[string, string]>,
  bodyByteLength: 2,
  streamError: null,
});

const makeUpstreamRecord = (id: string, name: string): UpstreamRecord => ({
  id,
  kind: 'custom',
  name,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  config: {
    baseUrl: `https://${id}.example.com`,
    apiKey: 'sk-test',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: false, authStyle: 'bearer' },
  },
  state: null,
});

const recordExchange = (
  dump: DumpAccumulator,
  upstreamId: string,
  status: number,
  headers: ReadonlyArray<readonly [string, string]>,
  bodyText: string,
): void => {
  const recorder = dump.httpCapture({
    upstreamId,
    url: `https://${upstreamId}.example.com/v1/responses`,
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: textEncoder.encode('{}'),
  });
  recorder.recordResponse({ status, headers });
  recorder.recordChunk(textEncoder.encode(bodyText));
  recorder.finish();
};

test('DumpAccumulator stamps TTFT only when writeCaptured marks the response streamed', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    { repo: new InMemoryRepo(), dumpStore: stubs.store, dumpBroker: stubs.broker },
  );
  dump.setTtftMs(150);

  await dump.writeCaptured({
    status: 200,
    headers: [['content-type', 'text/event-stream']],
    rawCaptured: false,
    streamed: true,
    bytes: new Uint8Array(),
    payloadBytes: 0,
    streamError: null,
  });

  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.ttftMs).toBe(150);
});

test('DumpAccumulator leaves TTFT absent on a non-streaming response even when upstream recorded a TTFT', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    { repo: new InMemoryRepo(), dumpStore: stubs.store, dumpBroker: stubs.broker },
  );
  dump.setTtftMs(150);

  await dump.writeCaptured({
    status: 200,
    headers: [['content-type', 'application/json']],
    rawCaptured: true,
    streamed: false,
    bytes: new Uint8Array(),
    payloadBytes: 0,
    streamError: null,
  });

  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.ttftMs).toBeNull();
});

test('DumpAccumulator accumulates multi-turn success tokens and retains the first non-null TTFT', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();
  await saveUpstreamForTest(repo.upstreams, makeUpstreamRecord('up_multi', 'Multi Turn'));

  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    { repo, dumpStore: stubs.store, dumpBroker: stubs.broker },
  );

  dump.setTtftMs(null);
  dump.setTtftMs(120);
  dump.setTtftMs(480);

  dump.success(
    { model: 'gpt-test', upstream: 'up_multi', pricing: null },
    { input_tokens: '100', input_cache_read_tokens: '25', output_tokens: '40' },
  );
  dump.success(
    { model: 'gpt-test', upstream: 'up_multi', pricing: null },
    null,
  );
  dump.success(
    { model: 'gpt-test', upstream: 'up_multi', pricing: null },
    { input_tokens: '60', output_tokens: '15' },
  );

  await dump.writeCaptured({
    status: 200,
    headers: [['content-type', 'text/event-stream']],
    rawCaptured: false,
    streamed: true,
    bytes: new Uint8Array(),
    payloadBytes: 0,
    streamError: null,
  });

  expect(stubs.stored).toHaveLength(1);
  const meta = stubs.stored[0]!.record.meta;
  expect(meta.ttftMs).toBe(120);
  expect(meta.inputTokens).toBe(185);
  expect(meta.outputTokens).toBe(55);
  expect(meta.model).toBe('gpt-test');
  expect(meta.upstream).toMatchObject({ id: 'up_multi', name: 'Multi Turn' });
});

test('DumpAccumulator selects the last exchange matching winning upstreamId for translated upstream views', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = new InMemoryRepo();
  await saveUpstreamForTest(repo.upstreams, makeUpstreamRecord('up_1', 'Failed Upstream'));
  await saveUpstreamForTest(repo.upstreams, makeUpstreamRecord('up_2', 'Winning Upstream'));
  await saveUpstreamForTest(repo.upstreams, makeUpstreamRecord('up_tool', 'Sub-Request Tool Upstream'));

  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    { repo, dumpStore: stubs.store, dumpBroker: stubs.broker },
  );

  dump.setUpstreamTargetApi('openaiResponses');
  recordExchange(dump, 'up_1', 503, [['content-type', 'application/json'], ['x-attempt', '1']], '{"attempt":1}');
  recordExchange(dump, 'up_2', 200, [['content-type', 'application/json'], ['x-turn', '1']], '{"winner":"turn1"}');
  recordExchange(dump, 'up_2', 200, [['content-type', 'application/json'], ['x-turn', '2']], '{"winner":"turn2"}');
  recordExchange(dump, 'up_tool', 200, [['content-type', 'application/json'], ['x-tool', 'search']], '{"tool":true}');
  dump.setUpstream('up_2');

  await dump.writeCaptured({
    status: 200,
    headers: [['content-type', 'application/json']],
    rawCaptured: true,
    streamed: false,
    bytes: textEncoder.encode('{"ok":true}'),
    payloadBytes: 11,
    streamError: null,
  });

  expect(stubs.stored).toHaveLength(1);
  const record = stubs.stored[0]!.record;
  expect(record.meta.upstream).toMatchObject({ id: 'up_2', name: 'Winning Upstream' });
  expect(record.response.upstream?.status).toBe(200);
  expect(record.response.upstream?.headers).toEqual([['content-type', 'application/json'], ['x-turn', '2']]);
  expect(record.response.upstream?.body.type).toBe('bytes');
  if (record.response.upstream?.body.type === 'bytes') {
    expect(textDecoder.decode(record.response.upstream.body.body)).toBe('{"winner":"turn2"}');
  }
});
