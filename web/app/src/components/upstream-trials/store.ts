import { create } from 'zustand';

import { tryModel, type Trial, type TrialModel } from '../../api/upstream-trials';

export interface TrialTarget {
  key: string;
  upstreamId: string;
  model: TrialModel;
}

export type TrialState =
  | { phase: 'queued' }
  | { phase: 'running' }
  | { phase: 'done'; trial: Trial; at: number };

const MAX_RUNNING = 6;
// Many upstreams limit how much one account may ask at once, and a refusal for
// that would read as a model that does not work.
const MAX_RUNNING_PER_UPSTREAM = 2;

interface TrialStore {
  states: Readonly<Record<string, TrialState>>;
  run: (targets: readonly TrialTarget[]) => void;
  /** Gives up on what has no result yet. */
  stop: () => void;
  /** Also forgets the results. */
  clear: () => void;
}

export const trialKey = (upstreamId: string, model: Pick<TrialModel, 'id' | 'kind'>): string =>
  JSON.stringify([upstreamId, model.kind, model.id]);

export const isPending = (state: TrialState | undefined): boolean => state?.phase === 'queued' || state?.phase === 'running';

export const useTrialStore = create<TrialStore>((set, get) => {
  let queue: TrialTarget[] = [];
  let running: TrialTarget[] = [];
  let batch = new AbortController();

  const settle = (target: TrialTarget, state: TrialState) =>
    set(({ states }) => ({ states: { ...states, [target.key]: state } }));

  const start = async (target: TrialTarget) => {
    const { signal } = batch;
    running.push(target);
    settle(target, { phase: 'running' });
    const startedAt = performance.now();
    const result = await tryModel(target.upstreamId, target.model, signal);
    if (signal.aborted) return;
    running = running.filter(other => other !== target);
    settle(target, {
      phase: 'done',
      at: Date.now(),
      trial: result.error
        ? { ok: false, status: null, durationMs: Math.round(performance.now() - startedAt), error: result.error.message }
        : result.data,
    });
    fill();
  };

  const fill = () => {
    while (running.length < MAX_RUNNING) {
      const next = queue.find(({ upstreamId }) =>
        running.filter(other => other.upstreamId === upstreamId).length < MAX_RUNNING_PER_UPSTREAM);
      if (next === undefined) return;
      queue = queue.filter(other => other !== next);
      void start(next);
    }
  };

  const abandon = () => {
    batch.abort();
    batch = new AbortController();
    queue = [];
    running = [];
  };

  return {
    states: {},
    run: targets => {
      const fresh = targets.filter(({ key }) => !isPending(get().states[key]));
      set(({ states }) => ({
        states: { ...states, ...Object.fromEntries(fresh.map(({ key }) => [key, { phase: 'queued' } as const])) },
      }));
      queue.push(...fresh);
      fill();
    },
    stop: () => {
      abandon();
      set(({ states }) => ({
        states: Object.fromEntries(Object.entries(states).filter(([, state]) => !isPending(state))),
      }));
    },
    clear: () => {
      abandon();
      set({ states: {} });
    },
  };
});
