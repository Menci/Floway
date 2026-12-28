import { expect, test } from 'vitest';

import type { TrialModel, TrialUpstream } from '../../../src/api/upstream-trials';
import { cheapKeys, matchesSearch, representative, tally, trialGroups } from '../../../src/components/upstream-trials/targets';

const model = (id: string, trial: TrialModel['trial'], enabled = true): TrialModel =>
  ({ id, kind: 'generation', displayName: null, enabled, trial });

const upstream = (id: string, models: TrialModel[], chosen: number | null = null): TrialUpstream =>
  ({ id, name: id, kind: 'custom', hue: 0, enabled: true, models, representative: chosen });

const MODELS = [model('edits', null), model('painter', 'image'), model('off', 'chat', false), model('chat', 'chat'), model('asked', 'chat')];

test('a scope narrows what is tried to an upstream or one model of it', () => {
  const upstreams = [upstream('a', MODELS), upstream('b', MODELS)];
  expect(trialGroups(upstreams, {}).map(({ targets }) => targets.length)).toEqual([5, 5]);
  const [group, ...others] = trialGroups(upstreams, { upstreamId: 'b', model: { id: 'chat', kind: 'generation' } });
  expect(others).toEqual([]);
  expect(group!.targets.map(({ model: { id }, upstreamId }) => [upstreamId, id])).toEqual([['b', 'chat']]);
});

test('choosing everything leaves out images and what cannot be tried', () => {
  const [group] = trialGroups([upstream('a', MODELS)], {});
  const cheap = new Set(cheapKeys(group!.targets));
  expect(group!.targets.filter(({ key }) => cheap.has(key)).map(({ model: { id } }) => id)).toEqual(['off', 'chat', 'asked']);
});

test('the model the server chose stands for an upstream unless a search left it out', () => {
  const [group] = trialGroups([upstream('a', MODELS, 4)], {});
  expect(representative(group!)?.model.id).toBe('asked');
  const found = { ...group!, targets: group!.targets.filter(target => !matchesSearch(target, 'ASK')) };
  expect(representative(found)?.model.id).toBe('chat');
  expect(representative(trialGroups([upstream('a', [model('painter', 'image')])], {})[0]!)).toBeUndefined();
});

test('counts what works, what failed, and what is left', () => {
  const [group] = trialGroups([upstream('a', MODELS)], {});
  const [first, second, third] = group!.targets;
  const trial = { ok: true, status: 200, durationMs: 1, error: null };
  expect(tally(group!.targets, {
    [first!.key]: { phase: 'done', at: 0, trial },
    [second!.key]: { phase: 'done', at: 0, trial: { ...trial, ok: false } },
    [third!.key]: { phase: 'running' },
  })).toEqual({ ok: 1, failed: 1, pending: 1 });
});
