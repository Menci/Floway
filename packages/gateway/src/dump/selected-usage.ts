import type { DumpAccumulator } from './accumulator.ts';
import type { MeasuredUsage, SelectedCandidate, UsageObservation } from '../data-plane/pipelines/common/facts.ts';
import type { TokenUsage } from '../repo/types.ts';
import { decimalStringToNumber } from '@floway-dev/protocols/common';

const TOKEN_METRICS = [
  ['input_tokens', 'input'],
  ['input_cache_read_tokens', 'input_cache_read'],
  ['input_cache_write_tokens', 'input_cache_write'],
  ['input_cache_write_1h_tokens', 'input_cache_write_1h'],
  ['input_image_tokens', 'input_image'],
  ['output_tokens', 'output'],
  ['output_image_tokens', 'output_image'],
] as const;

export const tokenUsageFromObservation = (observation: UsageObservation): TokenUsage | null => {
  if (observation.kind !== 'observed' || !('modelKey' in observation)) return null;
  const tokens: TokenUsage = {};
  let sawAny = false;
  for (const { quantities } of observation.usage) {
    for (const [metric, key] of TOKEN_METRICS) {
      const quantity = quantities[metric];
      if (quantity !== undefined) {
        tokens[key] = (tokens[key] ?? 0) + decimalStringToNumber(quantity);
        sawAny = true;
      }
    }
  }
  return sawAny ? tokens : null;
};

// Combine usage observations across multiple billable rounds (for example
// hosted-tool ReAct loops or multi-call compaction) into a single turn-level
// UsageObservation while preserving every billable entry.
export const mergeUsageObservations = (observations: readonly UsageObservation[]): UsageObservation => {
  const entries: MeasuredUsage[] = [];
  let modelKey: string | undefined;
  let sawObserved = false;
  let sawUpstreamError = false;

  for (const observation of observations) {
    if (observation.kind === 'observed') {
      sawObserved = true;
      if ('modelKey' in observation) {
        modelKey ??= observation.modelKey;
        entries.push(...observation.usage);
      }
    } else if (observation.kind === 'upstream-error') {
      sawUpstreamError = true;
    }
  }

  if (entries.length > 0 && modelKey !== undefined) {
    return { kind: 'observed', usage: entries, modelKey };
  }
  if (sawObserved) return { kind: 'observed', usage: [] };
  if (sawUpstreamError) return { kind: 'upstream-error' };
  return { kind: 'local' };
};

export const recordSelectedDumpMetadata = async (
  dump: DumpAccumulator,
  candidate: SelectedCandidate,
  usage?: Promise<UsageObservation> | readonly Promise<UsageObservation>[],
): Promise<void> => {
  // Stamp candidate identity and targetApi synchronously before awaiting
  // usage so a stream panic rejecting the usage deferred never loses model,
  // upstream, or translation attribution.
  dump.selectCandidate(candidate);
  if (usage === undefined) return;

  const promises = Array.isArray(usage) ? usage : [usage];
  const results = await Promise.allSettled(promises);
  for (const settled of results) {
    if (settled.status === 'fulfilled') {
      dump.addUsage(tokenUsageFromObservation(settled.value));
    } else {
      dump.markFailedIfUnset(settled.reason);
    }
  }
};
