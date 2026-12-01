import { expect, test } from 'vitest';

import { installDumpStubs } from './test-fixtures.ts';
import type { SelectedCandidate, UsageObservation } from '../../src/data-plane/pipelines/common/facts.ts';
import { DumpAccumulator } from '../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../src/dump/registry.ts';
import { mergeUsageObservations, recordSelectedDumpMetadata, tokenUsageFromObservation } from '../../src/dump/selected-usage.ts';
import { initRepo } from '../../src/repo/index.ts';
import type { ApiKey } from '../../src/repo/types.ts';
import { InMemoryRepo } from '../repo/memory.ts';
import { stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';

const buildApiKey = (): ApiKey => ({
  id: 'key_selected_usage',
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
});

const candidateFixture = (): SelectedCandidate => ({
  upstream: stubUpstreamSnapshot({ id: 'up_one', kind: 'custom' }),
  model: stubUpstreamModelSnapshot({ id: 'gpt-5', upstreamModelId: 'gpt-5-raw' }),
  targetApi: 'openaiResponses',
});

test('tokenUsageFromObservation maps and sums all 7 token buckets across entries', () => {
  const observation: UsageObservation = {
    kind: 'observed',
    modelKey: 'gpt-5',
    usage: [
      {
        quantities: {
          input_tokens: '10',
          input_cache_read_tokens: '20',
          input_cache_write_tokens: '30',
          input_cache_write_1h_tokens: '40',
          input_image_tokens: '50',
          output_tokens: '60',
          output_image_tokens: '70',
        },
        pricingFacts: {},
        reported: true,
      },
      {
        quantities: { input_tokens: '5', output_tokens: '15' },
        pricingFacts: {},
        reported: true,
      },
    ],
  };

  expect(tokenUsageFromObservation(observation)).toEqual({
    input: 15,
    input_cache_read: 20,
    input_cache_write: 30,
    input_cache_write_1h: 40,
    input_image: 50,
    output: 75,
    output_image: 70,
  });
  expect(tokenUsageFromObservation({ kind: 'observed', usage: [] })).toBeNull();
  expect(tokenUsageFromObservation({ kind: 'upstream-error' })).toBeNull();
  expect(tokenUsageFromObservation({ kind: 'local' })).toBeNull();
});

test('mergeUsageObservations combines multiple billable rounds and preserves fallback kinds', () => {
  const merged = mergeUsageObservations([
    {
      kind: 'observed',
      modelKey: 'gpt-5-raw',
      usage: [{ quantities: { input_tokens: '10', output_tokens: '5' }, pricingFacts: {}, reported: true }],
    },
    {
      kind: 'observed',
      modelKey: 'gpt-5-raw',
      usage: [{ quantities: { input_tokens: '20', output_tokens: '15' }, pricingFacts: {}, reported: true }],
    },
  ]);
  expect(merged).toEqual({
    kind: 'observed',
    modelKey: 'gpt-5-raw',
    usage: [
      { quantities: { input_tokens: '10', output_tokens: '5' }, pricingFacts: {}, reported: true },
      { quantities: { input_tokens: '20', output_tokens: '15' }, pricingFacts: {}, reported: true },
    ],
  });

  expect(mergeUsageObservations([{ kind: 'observed', usage: [] }])).toEqual({ kind: 'observed', usage: [] });
  expect(mergeUsageObservations([{ kind: 'upstream-error' }, { kind: 'local' }])).toEqual({ kind: 'upstream-error' });
  expect(mergeUsageObservations([{ kind: 'local' }])).toEqual({ kind: 'local' });
});

test('recordSelectedDumpMetadata stamps candidate synchronously, sums multi-round usage, and survives a rejecting round', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    buildApiKey(),
    { method: 'POST', path: '/v1/responses', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { tasks.push(p); },
    true,
    undefined,
    repo,
  );

  const round1: UsageObservation = {
    kind: 'observed',
    modelKey: 'gpt-5-raw',
    usage: [{ quantities: { input_tokens: '100', output_tokens: '40' }, pricingFacts: {}, reported: true }],
  };
  const round2: UsageObservation = {
    kind: 'observed',
    modelKey: 'gpt-5-raw',
    usage: [{ quantities: { input_tokens: '50', input_cache_read_tokens: '25', output_tokens: '10' }, pricingFacts: {}, reported: true }],
  };

  const metadata = recordSelectedDumpMetadata(dump, candidateFixture(), [
    Promise.resolve(round1),
    Promise.resolve(round2),
    Promise.reject(new Error('round 3 panicked')),
  ]);
  dump.finalize(200, [], metadata);
  await Promise.all(tasks);

  expect(stubs.stored).toHaveLength(1);
  const meta = stubs.stored[0]!.record.meta;
  expect(meta.model).toBe('gpt-5');
  expect(meta.targetApi).toBe('openaiResponses');
  expect(meta.inputTokens).toBe(175);
  expect(meta.outputTokens).toBe(50);
  expect(meta.error).toEqual({ kind: 'failed', reason: 'round 3 panicked' });
});

test('recordSelectedDumpMetadata observes rejections on later rounds before earlier rounds settle without unhandledRejection', async () => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const tasks: Promise<unknown>[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);

  try {
    const dump = new DumpAccumulator(
      buildApiKey(),
      { method: 'POST', path: '/v1/responses', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      p => { tasks.push(p); },
      true,
      undefined,
      repo,
    );

    const p1 = Promise.withResolvers<UsageObservation>();
    const p2 = Promise.withResolvers<UsageObservation>();

    const metadata = recordSelectedDumpMetadata(dump, candidateFixture(), [p1.promise, p2.promise]);
    // Reject p2 BEFORE p1 resolves, and let microtasks / timers flush before resolving p1.
    p2.reject(new Error('round 2 failed early'));
    await new Promise(resolve => setTimeout(resolve, 10));
    p1.resolve({
      kind: 'observed',
      modelKey: 'gpt-5-raw',
      usage: [{ quantities: { input_tokens: '12', output_tokens: '3' }, pricingFacts: {}, reported: true }],
    });

    dump.finalize(200, [], metadata);
    await Promise.all(tasks);

    expect(unhandled).toEqual([]);
    expect(stubs.stored).toHaveLength(1);
    const meta = stubs.stored[0]!.record.meta;
    expect(meta.inputTokens).toBe(12);
    expect(meta.outputTokens).toBe(3);
    expect(meta.error).toEqual({ kind: 'failed', reason: 'round 2 failed early' });
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
