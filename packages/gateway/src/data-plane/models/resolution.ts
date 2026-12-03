import { isEqual, uniqWith } from 'es-toolkit';

import { createAccessResolver } from '../../access-control/resolution.ts';
import { getRepo } from '../../repo/index.ts';
import type { ModelAliasRecord, Repo, ResolvedUpstreamModelMatch, StoredUpstreamRecord, User } from '../../repo/types.ts';
import type { AliasRules, ModelKind } from '@floway-dev/protocols/common';
import { toUpstreamSnapshot, type UpstreamModel, type UpstreamSnapshot } from '@floway-dev/upstream';

export interface ModelCandidate {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly rules?: AliasRules;
}

const shuffled = <T>(items: readonly T[]): T[] => {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
};

const orderAliasTargets = (alias: ModelAliasRecord): readonly ModelAliasRecord['targets'][number][] =>
  alias.selection === 'first-available' ? alias.targets : shuffled(alias.targets);

// Grouping by upstream keeps dual-form hits (unprefixed + prefixed on the same
// upstream) together when randomizing.
const buildTargetCandidates = (
  matches: readonly ResolvedUpstreamModelMatch[],
  kind: ModelKind,
  randomizeUpstreams: boolean,
  snapshotFor: (upstream: StoredUpstreamRecord) => UpstreamSnapshot,
): { readonly candidates: readonly ModelCandidate[]; readonly sawModel: boolean } => {
  if (matches.length === 0) return { candidates: [], sawModel: false };

  const groupsByUpstream = new Map<string, ModelCandidate[]>();
  const groupOrder: ModelCandidate[][] = [];
  let sawModel = false;

  for (const match of matches) {
    sawModel = true;
    if (match.model.kind !== kind) continue;
    const upstream = snapshotFor(match.upstream);
    const candidate: ModelCandidate = {
      upstream,
      model: match.model,
    };
    let group = groupsByUpstream.get(upstream.id);
    if (group === undefined) {
      group = [];
      groupsByUpstream.set(upstream.id, group);
      groupOrder.push(group);
    }
    group.push(candidate);
  }

  const orderedGroups = randomizeUpstreams ? shuffled(groupOrder) : groupOrder;
  return { candidates: orderedGroups.flat(), sawModel };
};

export interface EnumerateModelCandidatesInput {
  readonly repo?: Pick<Repo, 'modelAliases' | 'upstreamModels' | 'groups' | 'accessRecords'>;
  readonly subject: Pick<User, 'id' | 'isAdmin'>;
  // null = unrestricted; empty list = no upstreams visible.
  readonly upstreamIds: readonly string[] | null;
  readonly randomizeUpstreams: boolean;
  readonly model: string;
  readonly kind: ModelKind;
}

// Pure catalog query that resolves permitted model candidates with immutable
// upstream snapshots and zero fetcher or provider instantiation side effects.
export const enumerateModelCandidates = async ({
  repo = getRepo(),
  subject,
  upstreamIds,
  randomizeUpstreams,
  model,
  kind,
}: EnumerateModelCandidatesInput): Promise<{
  readonly candidates: readonly ModelCandidate[];
  readonly sawModel: boolean;
}> => {
  if (upstreamIds !== null && upstreamIds.length === 0) {
    return { candidates: [], sawModel: false };
  }

  const [alias, directMatches, subjectGroupIds] = await Promise.all([
    repo.modelAliases.getByName(model),
    repo.upstreamModels.resolve({ modelIds: [model], upstreamIds }),
    subject.isAdmin ? Promise.resolve(null) : repo.groups.listIdsByUserId(subject.id),
  ]);

  const orderedTargets = alias === null ? null : orderAliasTargets(alias);
  if (orderedTargets === null && directMatches.length === 0) {
    return { candidates: [], sawModel: false };
  }

  const targetModelIds = orderedTargets === null
    ? null
    : [...new Set(orderedTargets.map(target => target.target_model_id))];

  const [rawMatches, accessRecords] = await Promise.all([
    targetModelIds === null
      ? Promise.resolve(directMatches)
      : repo.upstreamModels.resolve({ modelIds: targetModelIds, upstreamIds }),
    subjectGroupIds === null
      ? Promise.resolve(null)
      : repo.accessRecords.listByPrincipals([
          { kind: 'user' as const, id: subject.id },
          ...subjectGroupIds.map(id => ({ kind: 'group' as const, id })),
        ]),
  ]);
  if (rawMatches.length === 0) {
    return { candidates: [], sawModel: false };
  }

  let permittedMatches: readonly ResolvedUpstreamModelMatch[];
  if (accessRecords === null) {
    permittedMatches = rawMatches;
  } else {
    const resolver = createAccessResolver(accessRecords);
    const evaluation = { targetGroups: new Set<number>(), subjectUserId: subject.id };
    const requirement = { permission: 'Model.Use' as const };
    const allowedByKey = new Map<string, boolean>();
    permittedMatches = rawMatches.filter(match => {
      const key = `${match.upstream.id}\0${match.matchedInputId}`;
      let allowed = allowedByKey.get(key);
      if (allowed === undefined) {
        allowed = resolver.satisfies(
          { kind: 'upstreamModel', upstreamId: match.upstream.id, model: { kind: 'exact', value: match.matchedInputId } },
          requirement,
          evaluation,
        );
        allowedByKey.set(key, allowed);
      }
      return allowed;
    });
  }
  if (permittedMatches.length === 0) {
    return { candidates: [], sawModel: false };
  }

  const snapshotsById = new Map<string, UpstreamSnapshot>();
  const snapshotFor = (record: StoredUpstreamRecord): UpstreamSnapshot => {
    let snapshot = snapshotsById.get(record.id);
    if (snapshot === undefined) {
      snapshot = toUpstreamSnapshot(record);
      snapshotsById.set(record.id, snapshot);
    }
    return snapshot;
  };

  if (orderedTargets === null) {
    return buildTargetCandidates(permittedMatches, kind, randomizeUpstreams, snapshotFor);
  }

  const matchesByInputId = new Map<string, ResolvedUpstreamModelMatch[]>();
  for (const match of permittedMatches) {
    let list = matchesByInputId.get(match.matchedInputId);
    if (list === undefined) {
      list = [];
      matchesByInputId.set(match.matchedInputId, list);
    }
    list.push(match);
  }

  let sawModel = false;
  const flat: ModelCandidate[] = [];
  for (const target of orderedTargets) {
    const targetMatches = matchesByInputId.get(target.target_model_id) ?? [];
    const result = buildTargetCandidates(targetMatches, kind, randomizeUpstreams, snapshotFor);
    if (result.sawModel) sawModel = true;
    for (const candidate of result.candidates) {
      flat.push({ ...candidate, rules: target.rules });
    }
  }
  const deduped = uniqWith(flat, (candidate, existing) =>
    candidate.model.id === existing.model.id
    && candidate.upstream.id === existing.upstream.id
    && isEqual(candidate.rules, existing.rules));
  return { candidates: deduped, sawModel };
};
