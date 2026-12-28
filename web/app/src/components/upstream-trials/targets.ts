import type { TrialModel, TrialUpstream } from '../../api/upstream-trials';
import { trialKey, type TrialState, type TrialTarget } from './store';

/** What is tried: every upstream, one of them, or one model of it. */
export interface TrialScope {
  upstreamId?: string;
  model?: Pick<TrialModel, 'id' | 'kind'>;
}

export interface TrialGroup {
  upstream: TrialUpstream;
  targets: TrialTarget[];
}

export const trialGroups = (upstreams: readonly TrialUpstream[], { model, upstreamId }: TrialScope): TrialGroup[] =>
  upstreams
    .filter(upstream => upstreamId === undefined || upstream.id === upstreamId)
    .map(upstream => ({
      upstream,
      targets: upstream.models
        .filter(({ id, kind }) => model === undefined || (id === model.id && kind === model.kind))
        .map(entry => ({ key: trialKey(upstream.id, entry), upstreamId: upstream.id, model: entry })),
    }));

export const canTry = ({ model }: TrialTarget): boolean => model.trial !== null;

/** Whether choosing everything includes it. An image costs too much for that. */
const isCheap = ({ model }: TrialTarget): boolean => model.trial !== null && model.trial !== 'image';

export const cheapKeys = (targets: readonly TrialTarget[]): string[] => targets.filter(isCheap).map(({ key }) => key);

/** The model that stands for the whole upstream, or for what a search left of it. */
export const representative = ({ targets, upstream }: TrialGroup): TrialTarget | undefined => {
  const chosen = upstream.representative === null ? undefined : upstream.models[upstream.representative];
  return targets.find(({ model }) => model === chosen)
    ?? targets.find(target => isCheap(target) && target.model.enabled);
};

export const matchesSearch = ({ model }: TrialTarget, search: string): boolean =>
  `${model.displayName ?? ''} ${model.id}`.toLowerCase().includes(search.trim().toLowerCase());

export const tally = (targets: readonly TrialTarget[], states: Readonly<Record<string, TrialState>>) => {
  const count = { ok: 0, failed: 0, pending: 0 };
  for (const { key } of targets) {
    const state = states[key];
    if (state === undefined) continue;
    if (state.phase !== 'done') count.pending++;
    else if (state.trial.ok) count.ok++;
    else count.failed++;
  }
  return count;
};
