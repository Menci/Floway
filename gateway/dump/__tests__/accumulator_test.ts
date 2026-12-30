import { expect, test } from 'vitest';

import { DumpAccumulator, type DumpUpstreamLookup } from '../src/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../src/registry.ts';
import { installDumpStubs } from './test-fixtures.ts';
import type { DumpUpstreamRef } from '@floway-dev/gateway-contracts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const buildApiKey = (overrides: { id?: string } = {}) => ({
  id: 'key_dump_acc_test',
  ...overrides,
});

const makeUpstreamLookup = (refs: readonly DumpUpstreamRef[] = []): DumpUpstreamLookup => {
  const byId = new Map(refs.map(ref => [ref.id, ref]));
  return {
    upstreams: {
      getById: async id => byId.get(id) ?? null,
    },
  };
};

const makeSnapshot = () => ({
  method: 'POST',
  path: '/v1/chat/completions',
  headers: [['content-type', 'application/json']] as Array<[string, string]>,
});

const makeUpstreamRecord = (id: string, name: string): DumpUpstreamRef => ({
  id,
  kind: 'custom',
  name,
  hue: 210,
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
    Date.now(),
    { repo: makeUpstreamLookup(), dumpStore: stubs.store, dumpBroker: stubs.broker },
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
    Date.now(),
    { repo: makeUpstreamLookup(), dumpStore: stubs.store, dumpBroker: stubs.broker },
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
  const repo = makeUpstreamLookup([makeUpstreamRecord('up_multi', 'Multi Turn')]);

  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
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
  const repo = makeUpstreamLookup([makeUpstreamRecord('up_1', 'Failed Upstream'), makeUpstreamRecord('up_2', 'Winning Upstream'), makeUpstreamRecord('up_tool', 'Sub-Request Tool Upstream')]);

  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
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
  if (record.response.upstream?.body.type === 'bytes' && record.response.upstream.body.body.kind === 'bytes') {
    expect(textDecoder.decode(record.response.upstream.body.body.bytes)).toBe('{"winner":"turn2"}');
  }
});

test('DumpAccumulator awaits streaming httpCapture request bodies before persisting', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    Date.now(),
    { repo: makeUpstreamLookup(), dumpStore: stubs.store, dumpBroker: stubs.broker },
  );

  let releaseSecondChunk!: () => void;
  const secondChunkGate = new Promise<void>(resolve => { releaseSecondChunk = resolve; });
  let step = 0;
  const recorder = dump.httpCapture({
    upstreamId: 'up_stream',
    url: 'https://up.example.com/v1/chat',
    method: 'POST',
    headers: [['content-type', 'application/json']],
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        step += 1;
        if (step === 1) {
          controller.enqueue(textEncoder.encode('{"part":1,'));
          return;
        }
        if (step === 2) {
          await secondChunkGate;
          controller.enqueue(textEncoder.encode('"part":2}'));
          return;
        }
        controller.close();
      },
    }),
  });
  recorder.recordResponse({ status: 200, headers: [['content-type', 'application/json']] });
  recorder.recordChunk(textEncoder.encode('{"ok":true}'));
  recorder.finish();

  const writePromise = dump.writeCaptured({
    status: 200,
    headers: [['content-type', 'application/json']],
    rawCaptured: true,
    streamed: false,
    bytes: textEncoder.encode('{"ok":true}'),
    payloadBytes: 11,
    streamError: null,
  });
  releaseSecondChunk();
  await writePromise;

  expect(stubs.stored).toHaveLength(1);
  const capturedBody = stubs.stored[0]!.record.capture?.exchanges[0]?.request.body;
  expect(capturedBody?.kind).toBe('bytes');
  if (capturedBody?.kind === 'bytes') {
    expect(textDecoder.decode(capturedBody.bytes)).toBe('{"part":1,"part":2}');
  }
});

test('DumpAccumulator records clientDisconnected while preserving explicit pipeline errors', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const repo = makeUpstreamLookup([]);

  const retainedOk = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    Date.now(),
    { repo, dumpStore: stubs.store, dumpBroker: stubs.broker },
  );
  retainedOk.markClientDisconnected();

  await retainedOk.writeCaptured({
    status: 200,
    headers: [],
    rawCaptured: false,
    streamed: false,
    bytes: new Uint8Array(),
    payloadBytes: 0,
    streamError: null,
  });

  const retainedWithUpstreamError = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    Date.now(),
    { repo, dumpStore: stubs.store, dumpBroker: stubs.broker },
  );
  retainedWithUpstreamError.markClientDisconnected();
  retainedWithUpstreamError.error('upstream', 'up_1');

  await retainedWithUpstreamError.writeCaptured({
    status: 499,
    headers: [],
    rawCaptured: false,
    streamed: false,
    bytes: new Uint8Array(),
    payloadBytes: 0,
    streamError: null,
  });

  expect(stubs.stored).toHaveLength(2);
  expect(stubs.stored[0]!.record.meta.clientDisconnected).toBe(true);
  expect(stubs.stored[0]!.record.meta.error).toBeNull();

  expect(stubs.stored[1]!.record.meta.clientDisconnected).toBe(true);
  expect(stubs.stored[1]!.record.meta.error).toEqual({ kind: 'upstream' });
});
