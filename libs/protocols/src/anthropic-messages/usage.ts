import type { OpenWire } from '../common/open-wire.ts';
import type * as Beta from './sdk-beta.ts';
import type * as Native from './sdk-stable.ts';
import { isRawNumber, readFiniteJsonNumber, readSafeJsonInteger, type MaybeRaw } from '@floway-dev/json-shared';

export type AnthropicMessagesUsageIteration = OpenWire<Beta.BetaIterationsUsage[number]>;

const cloneJsonPreservingRaw = <T>(value: T): T => {
  if (value === null || typeof value !== 'object' || isRawNumber(value)) return value;
  if (Array.isArray(value)) return value.map(cloneJsonPreservingRaw) as T;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    out[key] = cloneJsonPreservingRaw((value as Record<string, unknown>)[key]);
  }
  return out as T;
};

export const cloneAnthropicMessagesUsageIterations = (iterations: AnthropicMessagesUsageIteration[] | null): AnthropicMessagesUsageIteration[] | null =>
  iterations === null ? null : cloneJsonPreservingRaw(iterations);

export interface AnthropicMessagesCacheCreationTtlTokens {
  ephemeral_5m_input_tokens?: MaybeRaw<number>;
  ephemeral_1h_input_tokens?: MaybeRaw<number>;
}

export interface AnthropicMessagesCacheCreationTtlSnapshot {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

// Both SDK variants share required nullable fields; beta-only fields remain
// optional in the unified wire view. Open-string values pass through unchanged.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/d49bdab458000bcdffe77bd84b03293f31824fb3/src/resources/messages/messages.ts#L3905-L3955
export type AnthropicMessagesUsage = Omit<OpenWire<Native.Usage>, 'service_tier'> & Partial<Pick<OpenWire<Beta.BetaUsage>, 'iterations' | 'fallback_credit'>> & {
  service_tier: OpenWire<Native.Usage['service_tier']>;
  speed?: OpenWire<Beta.BetaUsage['speed']>;
};

export type AnthropicMessagesUsageDelta = Omit<Pick<AnthropicMessagesUsage, 'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens' | 'output_tokens_details' | 'server_tool_use' | 'iterations' | 'fallback_credit'>, 'input_tokens'> & {
  input_tokens: MaybeRaw<number> | null;
};

export interface AnthropicMessagesUsageDeltaEx extends AnthropicMessagesUsageDelta {
  // new-api sends the complete usage snapshot in its final delta, including TTL buckets.
  // https://github.com/QuantumNous/new-api/blob/6370b29424168039e94d40d610191e7d2e65dbf4/relaykit/relayconvert/internal/oai_chat/to_claude_messages_resp.go#L215-L235
  cache_creation?: AnthropicMessagesCacheCreationTtlTokens | null;
  // Floway uses the same full-usage convention for late fixed metadata.
  service_tier?: AnthropicMessagesUsage['service_tier'];
  speed?: AnthropicMessagesUsage['speed'];
  inference_geo?: AnthropicMessagesUsage['inference_geo'];
}

export const createAnthropicMessagesUsage = (inputTokens: number, outputTokens: number): AnthropicMessagesUsage => ({
  input_tokens: inputTokens,
  output_tokens: outputTokens,
  cache_creation: null,
  cache_creation_input_tokens: null,
  cache_read_input_tokens: null,
  inference_geo: null,
  output_tokens_details: null,
  server_tool_use: null,
  service_tier: null,
});

export const usageDeltaKeys = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens_details', 'server_tool_use', 'iterations', 'fallback_credit'] as const;

export const toAnthropicMessagesUsageDelta = (usage: AnthropicMessagesUsage | AnthropicMessagesUsageDelta): AnthropicMessagesUsageDelta => ({
  input_tokens: usage.input_tokens,
  output_tokens: usage.output_tokens,
  cache_creation_input_tokens: usage.cache_creation_input_tokens,
  cache_read_input_tokens: usage.cache_read_input_tokens,
  output_tokens_details: usage.output_tokens_details,
  server_tool_use: usage.server_tool_use,
  ...(usage.iterations === undefined ? {} : { iterations: usage.iterations }),
  ...(usage.fallback_credit === undefined ? {} : { fallback_credit: usage.fallback_credit }),
});

export const toAnthropicMessagesUsageDeltaEx = (usage: AnthropicMessagesUsage): AnthropicMessagesUsageDeltaEx => ({
  ...toAnthropicMessagesUsageDelta(usage),
  ...(usage.cache_creation === null ? {} : { cache_creation: usage.cache_creation }),
  ...(usage.service_tier === null ? {} : { service_tier: usage.service_tier }),
  ...(usage.speed == null ? {} : { speed: usage.speed }),
  ...(usage.inference_geo === null ? {} : { inference_geo: usage.inference_geo }),
});

export interface AnthropicMessagesCacheCreationUsage {
  cache_creation_input_tokens?: MaybeRaw<number>;
  cache_creation?: AnthropicMessagesCacheCreationTtlTokens;
}

// Usage as Floway accounts for it: the upstream counters with every `null`
// already collapsed to absence, so consumers test presence rather than repeat
// the wire's two spellings of "no value". `iterations` keeps its explicit
// `null`, which upstream uses to state that a turn ran no iterations at all.
export interface AnthropicMessagesUsageSnapshot {
  cache_creation_input_tokens?: number;
  cache_creation?: AnthropicMessagesCacheCreationTtlSnapshot;
  input_tokens?: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  output_tokens_details?: { thinking_tokens: number };
  service_tier?: string;
  speed?: string;
  iterations?: AnthropicMessagesUsageIteration[] | null;
}

const present = <T>(value: T | null | undefined): value is T => value !== null && value !== undefined;

const toSnapshotCacheCreation = (
  cacheCreation: AnthropicMessagesCacheCreationTtlTokens,
): AnthropicMessagesCacheCreationTtlSnapshot => {
  const m5 = readFiniteJsonNumber(cacheCreation.ephemeral_5m_input_tokens);
  const h1 = readFiniteJsonNumber(cacheCreation.ephemeral_1h_input_tokens);
  return {
    ...(m5 !== undefined ? { ephemeral_5m_input_tokens: m5 } : {}),
    ...(h1 !== undefined ? { ephemeral_1h_input_tokens: h1 } : {}),
  };
};

const toSnapshotOutputDetails = (
  details: { thinking_tokens: MaybeRaw<number> },
): { thinking_tokens: number } | undefined => {
  const thinkingTokens = readFiniteJsonNumber(details.thinking_tokens);
  return thinkingTokens === undefined ? undefined : { thinking_tokens: thinkingTokens };
};

export const anthropicMessagesUsageSnapshot = (usage?: Partial<Omit<AnthropicMessagesUsage, 'input_tokens' | 'cache_creation' | 'output_tokens'>> & { output_tokens: MaybeRaw<number>; input_tokens?: MaybeRaw<number> | null; cache_creation?: AnthropicMessagesCacheCreationTtlTokens | null }): AnthropicMessagesUsageSnapshot => {
  if (usage === undefined) return { output_tokens: 0 };
  const outputTokens = readFiniteJsonNumber(usage.output_tokens) ?? 0;
  const inputTokens = readFiniteJsonNumber(usage.input_tokens);
  const cacheRead = readFiniteJsonNumber(usage.cache_read_input_tokens);
  const cacheCreationInput = readFiniteJsonNumber(usage.cache_creation_input_tokens);
  const outputDetails = present(usage.output_tokens_details) ? toSnapshotOutputDetails(usage.output_tokens_details) : undefined;
  return {
    output_tokens: outputTokens,
    ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheCreationInput !== undefined ? { cache_creation_input_tokens: cacheCreationInput } : {}),
    ...(present(usage.cache_creation) ? { cache_creation: toSnapshotCacheCreation(usage.cache_creation) } : {}),
    ...(outputDetails !== undefined ? { output_tokens_details: outputDetails } : {}),
    ...(present(usage.service_tier) ? { service_tier: usage.service_tier } : {}),
    ...(present(usage.speed) ? { speed: usage.speed } : {}),
    ...(usage.iterations === undefined ? {} : { iterations: cloneAnthropicMessagesUsageIterations(usage.iterations) }),
  };
};

export const mergeAnthropicMessagesUsageSnapshot = (
  current: AnthropicMessagesUsageSnapshot,
  delta: Partial<AnthropicMessagesUsageDeltaEx> & { output_tokens: MaybeRaw<number> },
): AnthropicMessagesUsageSnapshot => {
  const { cache_creation: currentCacheCreation, ...rest } = current;
  const cacheCreation = delta.cache_creation === undefined
    ? currentCacheCreation
    : delta.cache_creation === null
      ? null
      : toSnapshotCacheCreation(delta.cache_creation);
  const outputTokens = readFiniteJsonNumber(delta.output_tokens) ?? current.output_tokens;
  const inputTokens = readFiniteJsonNumber(delta.input_tokens);
  const cacheRead = readFiniteJsonNumber(delta.cache_read_input_tokens);
  const cacheCreationInput = readFiniteJsonNumber(delta.cache_creation_input_tokens);
  const outputDetails = present(delta.output_tokens_details) ? toSnapshotOutputDetails(delta.output_tokens_details) : undefined;
  return {
    ...rest,
    ...(present(cacheCreation) ? { cache_creation: cacheCreation } : {}),
    ...(present(delta.service_tier) ? { service_tier: delta.service_tier } : {}),
    ...(present(delta.speed) ? { speed: delta.speed } : {}),
    output_tokens: outputTokens,
    ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
    ...(cacheRead !== undefined ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheCreationInput !== undefined ? { cache_creation_input_tokens: cacheCreationInput } : {}),
    ...(outputDetails !== undefined ? { output_tokens_details: outputDetails } : {}),
    ...(present(delta.iterations) ? { iterations: cloneAnthropicMessagesUsageIterations(delta.iterations) } : {}),
  };
};

const requireNonNegativeSafeInteger = (name: string, value: MaybeRaw<number> | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = readSafeJsonInteger(value);
  if (parsed === undefined || parsed < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer: ${String(value)}`);
  }
  return parsed;
};

export const splitAnthropicMessagesCacheCreationTokens = (
  usage: AnthropicMessagesCacheCreationUsage,
): { cacheWrite: number; cacheWrite1h: number } => {
  const flat = requireNonNegativeSafeInteger('cache_creation_input_tokens', usage.cache_creation_input_tokens);
  const cacheWrite5m = requireNonNegativeSafeInteger('ephemeral_5m_input_tokens', usage.cache_creation?.ephemeral_5m_input_tokens);
  const cacheWrite1h = requireNonNegativeSafeInteger('ephemeral_1h_input_tokens', usage.cache_creation?.ephemeral_1h_input_tokens);

  if (flat === undefined) {
    return { cacheWrite: cacheWrite5m ?? 0, cacheWrite1h: cacheWrite1h ?? 0 };
  }
  if (cacheWrite5m !== undefined && cacheWrite1h !== undefined) {
    if (cacheWrite5m + cacheWrite1h !== flat) {
      throw new RangeError('cache creation TTL counts must sum to cache_creation_input_tokens');
    }
    return { cacheWrite: cacheWrite5m, cacheWrite1h };
  }
  if (cacheWrite5m !== undefined) {
    if (cacheWrite5m > flat) throw new RangeError('cache creation TTL counts exceed cache_creation_input_tokens');
    return { cacheWrite: cacheWrite5m, cacheWrite1h: flat - cacheWrite5m };
  }
  if (cacheWrite1h !== undefined) {
    if (cacheWrite1h > flat) throw new RangeError('cache creation TTL counts exceed cache_creation_input_tokens');
    return { cacheWrite: flat - cacheWrite1h, cacheWrite1h };
  }
  return { cacheWrite: flat, cacheWrite1h: 0 };
};
