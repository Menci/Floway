import { expect, test } from 'vitest';

import { installDumpStubs } from './test-fixtures.ts';
import { DumpAccumulator } from '../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../src/dump/registry.ts';
import type { ApiKey } from '../../src/repo/types.ts';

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

const makeSnapshot = () => ({
  method: 'POST',
  path: '/v1/chat/completions',
  headers: [['content-type', 'application/json']] as Array<[string, string]>,
  bodyByteLength: 2,
  streamError: null,
});

test('DumpAccumulator stamps TTFT only when writeCaptured or finalize marks the response streamed', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const scheduler = (p: Promise<unknown>) => { tasks.push(p); };

  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    scheduler,
  );
  dump.setTtftMs(150);

  dump.finalize(200, []);
  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.ttftMs).toBe(150);
});

test('DumpAccumulator leaves TTFT absent on a non-streaming response even when upstream recorded a TTFT', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const scheduler = (p: Promise<unknown>) => { tasks.push(p); };

  const dump = new DumpAccumulator(
    buildApiKey(),
    makeSnapshot(),
    new Uint8Array([123, 125]),
    Date.now(),
    scheduler,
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
  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.ttftMs).toBeNull();
});
