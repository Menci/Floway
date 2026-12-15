import { isEqual, uniqWith } from 'es-toolkit';

import { createAccessResolver } from '@floway-dev/gateway-access-control';
import { modelMatchesAliasKind, type AliasRules } from '@floway-dev/gateway-contracts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { ModelAliasRecord, Repo, ResolvedUpstreamModelMatch, StoredUpstreamRecord, User } from '@floway-dev/gateway-repo';
import { toUpstreamSnapshot, type UpstreamModel, type UpstreamSnapshot } from '@floway-dev/upstream';
import type { ModelKind } from '@floway-dev/upstream-shared';

export interface GatewayModelCandidate {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly rules?: AliasRules;
  // Set when this candidate was resolved through a model alias, preserving the
  // alias's declared kind even when an `image` alias points at a `chat` model.
  readonly aliasKind?: ModelKind;
}

export interface EnumerateModelCandidatesInput {
  readonly subject: User;
  // null = unrestricted; empty list = no upstreams visible.
  readonly upstreamIds: readonly string[] | null;
  readonly randomizeUpstreams: boolean;
  readonly model: string;
  readonly kind: ModelKind | readonly ModelKind[];
  readonly repo?: Repo;
}

// Fisher-Yates ordering is shared by the two independent routing axes:
// alias targets and the non-empty upstream candidate groups produced for one
// concrete model. Keeping the calls independent lets each alias target choose
// its own upstream order without introducing request-scoped routing state.
const shuffled = <T>(items: readonly T[]): T[] => {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};

const orderAliasTargets = (alias: ModelAliasRecord): readonly ModelAliasRecord['targets'][number][] => {
  if (alias.selection === 'first-available') return alias.targets;
  return shuffled(alias.targets);
};

// Build candidates for one concrete inbound model id from pre-resolved,
// Model.Use-authorized matches. Grouping by upstream keeps dual-form hits
// (unprefixed + prefixed on the same upstream) together when randomizing.
const buildTargetCandidates = (
  matches: readonly ResolvedUpstreamModelMatch[],
  matchesKind: (model: UpstreamModel) => boolean,
  randomizeUpstreams: boolean,
  snapshotFor: (upstream: StoredUpstreamRecord) => UpstreamSnapshot,
): { readonly candidates: readonly GatewayModelCandidate[]; readonly sawModel: boolean } => {
  if (matches.length === 0) return { candidates: [], sawModel: false };

  const groupsByUpstream = new Map<string, GatewayModelCandidate[]>();
  const groupOrder: GatewayModelCandidate[][] = [];
  let sawModel = false;

  for (const match of matches) {
    sawModel = true;
    if (!matchesKind(match.model)) continue;
    const upstream = snapshotFor(match.upstream);
    const candidate: GatewayModelCandidate = {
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

// Pure catalog candidate discovery: resolves alias targets, upstream models,
// and caller Model.Use grants without performing any proxy catalog loads or
// fetcher construction.
export const enumerateModelCandidates = async ({
  subject,
  upstreamIds,
  randomizeUpstreams,
  model,
  kind,
  repo = getRepo(),
}: EnumerateModelCandidatesInput): Promise<{
  readonly candidates: readonly GatewayModelCandidate[];
  readonly sawModel: boolean;
}> => {
  if (upstreamIds?.length === 0) {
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

  const snapshotCache = new Map<string, UpstreamSnapshot>();
  const snapshotFor = (record: StoredUpstreamRecord): UpstreamSnapshot => {
    let snapshot = snapshotCache.get(record.id);
    if (snapshot === undefined) {
      snapshot = toUpstreamSnapshot(record);
      snapshotCache.set(record.id, snapshot);
    }
    return snapshot;
  };

  const allowedKinds: readonly ModelKind[] = typeof kind === 'string' ? [kind] : kind;

  if (alias === null || orderedTargets === null) {
    return buildTargetCandidates(
      permittedMatches,
      candidateModel => allowedKinds.includes(candidateModel.kind),
      randomizeUpstreams,
      snapshotFor,
    );
  }

  const aliasKind = alias.kind;
  if (!allowedKinds.includes(aliasKind)) {
    return { candidates: [], sawModel: true };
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
  const flat: GatewayModelCandidate[] = [];
  for (const target of orderedTargets) {
    const targetMatches = matchesByInputId.get(target.target_model_id) ?? [];
    const result = buildTargetCandidates(
      targetMatches,
      candidateModel => modelMatchesAliasKind(candidateModel, aliasKind),
      randomizeUpstreams,
      snapshotFor,
    );
    if (result.sawModel) sawModel = true;
    for (const candidate of result.candidates) {
      flat.push({ ...candidate, rules: target.rules, aliasKind });
    }
  }
  const deduped = uniqWith(flat, (candidate, existing) =>
    candidate.model.id === existing.model.id
    && candidate.upstream.id === existing.upstream.id
    && isEqual(candidate.rules, existing.rules));
  return { candidates: deduped, sawModel };
};
