// Synthesizes the alias entries that join the real-model catalog inside
// the listing pipeline. Every visible alias becomes one `InternalModel`
// row on the alias-row branch of the discriminated union: metadata
// (`limits`, `chat`, `endpoints`, `pricing`) is computed against the
// currently-available targets, and the `aliasedFrom` sidecar carries the
// operator's alias record so wire-projection layers can render the
// alias-of relationship without a second round trip.
//
// `limits`, `chat`, `endpoints`, and `pricing` are computed against the
// GATEWAY-WIDE addressable surface — every caller sees the same numbers
// for the same alias, independent of caller visibility. The operator's
// stored `announced_metadata` override still wins at sub-block
// granularity (a present `limits` / `chat` replaces the computed
// counterpart wholesale, not per-leaf). The intersection is the safe
// lower bound for the inbound request — every reported capability
// survives no matter which target the resolver picks.
//
// Collision: when an alias's `name` exactly equals a real model id, the
// alias entry replaces the real entry in the final catalog.

import type { AddressableIdEntry } from './addressable.ts';
import { unionEndpoints } from './endpoint-union.ts';
import type { ModelAliasRecord } from '../../repo/types.ts';
import { composeAliasDisplayName } from '@floway-dev/protocols/common';
import type { AliasTarget, AnnouncedMetadata, ChatModelInfo, OpaqueBlobCompatibilityScope, PublicModelLimits } from '@floway-dev/protocols/common';
import type { InternalAliasedFrom, InternalModel } from '@floway-dev/upstream';

export interface ListedAliasInputs {
  readonly aliases: readonly ModelAliasRecord[];
  readonly gatewayAddressableModelIds: readonly AddressableIdEntry[];
  readonly callerAddressableModelIds: readonly AddressableIdEntry[];
  readonly narrowTargets: boolean;
}

const intersectArrays = <T>(arrays: readonly (readonly T[])[]): T[] => {
  if (arrays.length === 0) return [];
  const [head, ...tail] = arrays;
  return head.filter(value => tail.every(other => other.includes(value)));
};

const intersectField = <Src, R>(
  items: readonly Src[],
  pick: (src: Src) => R | undefined,
  merge: (values: readonly R[]) => R | undefined,
): R | undefined => {
  if (items.length === 0) return undefined;
  const picked: R[] = [];
  for (const src of items) {
    const v = pick(src);
    if (v === undefined) return undefined;
    picked.push(v);
  }
  return merge(picked);
};

// Apply the rule-driven downgrade: a target with a pinned rule reports
// the corresponding catalog sub-field as unsupported (= undefined) for
// the purposes of intersection.
const effectiveChatForIntersection = (chat: ChatModelInfo | undefined, target: AliasTarget): ChatModelInfo | undefined => {
  if (chat === undefined) return undefined;
  const ruleReasoning = target.rules.reasoning;
  if (ruleReasoning === undefined) return chat;
  if (chat.reasoning === undefined) return chat;

  const reasoning: NonNullable<ChatModelInfo['reasoning']> = { ...chat.reasoning };
  if (ruleReasoning.effort !== undefined) delete reasoning.effort;
  if (ruleReasoning.budget_tokens !== undefined) delete reasoning.budget_tokens;
  if (ruleReasoning.adaptive === true) delete reasoning.adaptive;

  return { ...chat, reasoning };
};

const intersectReasoning = (
  rs: readonly NonNullable<ChatModelInfo['reasoning']>[],
): NonNullable<ChatModelInfo['reasoning']> | undefined => {
  const result: NonNullable<ChatModelInfo['reasoning']> = {};

  const effort = intersectField(rs, r => r.effort, efforts => {
    const supported = intersectArrays(efforts.map(e => e.supported));
    if (supported.length === 0) return undefined;
    const defaults = new Set(efforts.map(e => e.default));
    const agreed = defaults.size === 1 ? [...defaults][0] : undefined;
    return { supported, default: agreed !== undefined && supported.includes(agreed) ? agreed : supported[0] };
  });
  if (effort !== undefined) result.effort = effort;

  const budgetTokens = intersectField(rs, r => r.budget_tokens, budgets => {
    const min = intersectField(budgets, b => b.min, ns => Math.max(...ns));
    const max = intersectField(budgets, b => b.max, ns => Math.min(...ns));
    return min !== undefined && max !== undefined && min <= max ? { min, max } : undefined;
  });
  if (budgetTokens !== undefined) result.budget_tokens = budgetTokens;

  const adaptive = intersectField(rs, r => r.adaptive, () => true as const);
  if (adaptive !== undefined) result.adaptive = adaptive;
  const mandatory = intersectField(rs, r => r.mandatory, () => true as const);
  if (mandatory !== undefined) result.mandatory = mandatory;

  return Object.keys(result).length > 0 ? result : undefined;
};

const intersectChat = (chats: readonly ChatModelInfo[]): ChatModelInfo | undefined => {
  const result: ChatModelInfo = {};

  const modalities = intersectField(chats, c => c.modalities, mods => {
    const input = intersectArrays(mods.map(m => m.input));
    const output = intersectArrays(mods.map(m => m.output));
    return input.length > 0 && output.length > 0 ? { input, output } : undefined;
  });
  if (modalities !== undefined) result.modalities = modalities;

  const imageDetailOriginal = intersectField(chats, c => c.image_detail_original, values => values.every(v => v));
  if (imageDetailOriginal !== undefined) result.image_detail_original = imageDetailOriginal;

  const reasoning = intersectField(chats, c => c.reasoning, intersectReasoning);
  if (reasoning !== undefined) result.reasoning = reasoning;

  return Object.keys(result).length > 0 ? result : undefined;
};

const LIMIT_KEYS = ['max_context_window_tokens', 'max_prompt_tokens', 'max_output_tokens'] as const;

const intersectLimits = (limitsList: readonly PublicModelLimits[]): PublicModelLimits => {
  const result: PublicModelLimits = {};
  for (const key of LIMIT_KEYS) {
    const value = intersectField(limitsList, l => l[key], values => Math.min(...values));
    if (value !== undefined) result[key] = value;
  }
  return result;
};

const commonOpaqueBlobCompatibilityScope = (
  models: readonly InternalModel[],
): OpaqueBlobCompatibilityScope => {
  const [first, ...rest] = models;
  const scope = first?.opaqueBlobCompatibilityScope;
  if (scope !== undefined && rest.every(model =>
    model.opaqueBlobCompatibilityScope?.bindToUpstream === scope.bindToUpstream
    && model.opaqueBlobCompatibilityScope?.key === scope.key)) {
    return scope;
  }
  return { bindToUpstream: true };
};

const buildAliasedFrom = (
  alias: ModelAliasRecord,
  callerSet: ReadonlySet<string>,
  narrowTargets: boolean,
): InternalAliasedFrom => {
  if (!narrowTargets) {
    return { selection: alias.selection, targets: alias.targets };
  }
  const targets = alias.targets.filter(t => callerSet.has(t.target_model_id));
  return { selection: alias.selection, targets };
};

const computeAutomaticMetadata = (
  availableTargets: readonly { target: AliasTarget; real: InternalModel }[],
): { limits: PublicModelLimits; chat: ChatModelInfo | undefined } => {
  const limits = intersectLimits(availableTargets.map(({ real }) => real.limits));

  const effectiveChats = availableTargets
    .map(({ target, real }) => effectiveChatForIntersection(real.chat, target))
    .filter((c): c is ChatModelInfo => c !== undefined);
  const chat = effectiveChats.length === availableTargets.length
    ? intersectChat(effectiveChats)
    : undefined;

  return { limits, chat };
};

const mergeWithOverride = (
  computed: { limits: PublicModelLimits; chat: ChatModelInfo | undefined },
  override: AnnouncedMetadata,
): { limits: PublicModelLimits; chat: ChatModelInfo | undefined } => ({
  limits: override.limits ?? computed.limits,
  chat: override.chat ?? computed.chat,
});

const synthesizeOne = (
  alias: ModelAliasRecord,
  gatewayById: ReadonlyMap<string, InternalModel>,
  callerSet: ReadonlySet<string>,
  narrowTargets: boolean,
): InternalModel | null => {
  const gatewayAvailable = alias.targets
    .map(target => ({ target, real: gatewayById.get(target.target_model_id) }))
    .filter((entry): entry is { target: AliasTarget; real: InternalModel } => entry.real !== undefined && entry.real.kind === alias.kind);
  if (gatewayAvailable.length === 0) return null;

  const callerHasAny = gatewayAvailable.some(e => callerSet.has(e.target.target_model_id));
  if (!callerHasAny) return null;

  const displayName = alias.displayName ?? (alias.targets.length === 1
    ? composeAliasDisplayName(alias.targets[0].target_model_id, alias.targets[0].rules)
    : alias.name);

  const computed = computeAutomaticMetadata(gatewayAvailable);
  const { limits, chat } = alias.announcedMetadata !== null
    ? mergeWithOverride(computed, alias.announcedMetadata)
    : computed;

  const endpoints = unionEndpoints(gatewayAvailable.map(({ real }) => real.endpoints));
  const singleTargetPricing = gatewayAvailable.length === 1 ? gatewayAvailable[0].real.pricing : undefined;

  return {
    id: alias.name,
    display_name: displayName,
    limits,
    kind: alias.kind,
    endpoints,
    opaqueBlobCompatibilityScope: commonOpaqueBlobCompatibilityScope(gatewayAvailable.map(({ real }) => real)),
    aliasedFrom: buildAliasedFrom(alias, callerSet, narrowTargets),
    ...(chat !== undefined ? { chat } : {}),
    ...(singleTargetPricing !== undefined ? { pricing: singleTargetPricing } : {}),
  };
};

const sortAliases = (aliases: readonly ModelAliasRecord[]): ModelAliasRecord[] =>
  [...aliases].sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name));

export const synthesizeListedAliases = (input: ListedAliasInputs): InternalModel[] => {
  // `visibleInModelsList` is a listing flag only — `models/resolution.ts` does
  // not consult it, so a hidden alias stays reachable at request dispatch.
  const visible = sortAliases(input.aliases.filter(alias => alias.visibleInModelsList));
  if (visible.length === 0) return [];

  const gatewayById = new Map<string, InternalModel>();
  for (const entry of input.gatewayAddressableModelIds) gatewayById.set(entry.id, entry.model);
  const callerSet = new Set<string>();
  for (const entry of input.callerAddressableModelIds) callerSet.add(entry.id);

  const out: InternalModel[] = [];
  for (const alias of visible) {
    const synthesized = synthesizeOne(alias, gatewayById, callerSet, input.narrowTargets);
    if (synthesized !== null) out.push(synthesized);
  }
  return out;
};

export const mergeAliasesIntoModels = (input: {
  readonly realModels: readonly InternalModel[];
  readonly gatewayAddressableModelIds: readonly AddressableIdEntry[];
  readonly callerAddressableModelIds: readonly AddressableIdEntry[];
  readonly aliases: readonly ModelAliasRecord[];
  readonly narrowTargets: boolean;
}): InternalModel[] => {
  const { realModels, gatewayAddressableModelIds, callerAddressableModelIds, aliases, narrowTargets } = input;
  const aliasEntries = synthesizeListedAliases({
    aliases,
    gatewayAddressableModelIds,
    callerAddressableModelIds,
    narrowTargets,
  });
  if (aliasEntries.length === 0) return [...realModels];
  const aliasIds = new Set(aliasEntries.map(entry => entry.id));
  return [
    ...realModels.filter(model => !aliasIds.has(model.id)),
    ...aliasEntries,
  ];
};
