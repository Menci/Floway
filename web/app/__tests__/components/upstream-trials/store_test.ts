import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { tryModel, type Trial } from '../../../src/api/upstream-trials';
import { trialKey, useTrialStore, type TrialTarget } from '../../../src/components/upstream-trials/store';

vi.mock('../../../src/api/upstream-trials', () => ({ tryModel: vi.fn() }));

interface Running {
  upstreamId: string;
  model: string;
  signal: AbortSignal;
  answer: (trial: Partial<Trial>) => Promise<void>;
}

let running: Running[];

beforeEach(() => {
  running = [];
  vi.mocked(tryModel).mockImplementation((upstreamId, model, signal) => new Promise(resolve => {
    running.push({
      upstreamId,
      model: model.id,
      signal: signal!,
      answer: async trial => {
        resolve({ data: { ok: true, status: 200, durationMs: 1, error: null, ...trial } });
        await Promise.resolve();
        await Promise.resolve();
      },
    });
  }));
});

afterEach(() => useTrialStore.getState().clear());

const targets = (upstreamId: string, count: number): TrialTarget[] => Array.from({ length: count }, (_, index) => {
  const model = { id: `m${index}`, kind: 'generation', displayName: null, enabled: true, trial: 'chat' } as const;
  return { key: trialKey(upstreamId, model), upstreamId, model };
});

const phases = () => Object.values(useTrialStore.getState().states).map(({ phase }) => phase);

test('asks two models of an upstream and six in all at a time', async () => {
  useTrialStore.getState().run(['a', 'b', 'c', 'd'].flatMap(id => targets(id, 3)));
  expect(running.map(({ upstreamId }) => upstreamId)).toEqual(['a', 'a', 'b', 'b', 'c', 'c']);
  await running[0]!.answer({});
  expect(running.slice(6).map(({ model, upstreamId }) => [upstreamId, model])).toEqual([['a', 'm2']]);
  await running[1]!.answer({ ok: false, status: 401, error: 'bad key' });
  expect(running.slice(7).map(({ model, upstreamId }) => [upstreamId, model])).toEqual([['d', 'm0']]);
  expect(phases().filter(phase => phase === 'done')).toHaveLength(2);
});

test('does not ask twice for what has no result yet', () => {
  const [target] = targets('a', 1);
  useTrialStore.getState().run([target!]);
  useTrialStore.getState().run([target!]);
  expect(running).toHaveLength(1);
});

test('stopping gives up on what has no result yet and keeps the others', async () => {
  const chosen = targets('a', 4);
  useTrialStore.getState().run(chosen);
  await running[0]!.answer({});
  useTrialStore.getState().stop();
  expect(running.slice(1).every(({ signal }) => signal.aborted)).toBe(true);
  expect(Object.keys(useTrialStore.getState().states)).toEqual([chosen[0]!.key]);
  // What was given up on can be asked for again.
  useTrialStore.getState().run(chosen.slice(1));
  expect(phases()).toEqual(['done', 'running', 'running', 'queued']);
});
