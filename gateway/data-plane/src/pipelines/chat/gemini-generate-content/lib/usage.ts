import { tokenUsageFromBillableUsage, type BillableUsage } from '../../../../shared/metering/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import type { StreamCompletenessTracker } from '../../common/index.ts';
import { billableServiceTier } from '@floway-dev/pricing';
import { splitInclusiveInputTokens } from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentCandidateCompletion,
  isGeminiGenerateContentErrorEvent,
  isGeminiGenerateContentTerminalEvent,
  type GeminiGenerateContentModalityTokenCount,
  type GeminiGenerateContentStreamEvent,
  type GeminiGenerateContentUsageMetadata,
} from '@floway-dev/protocols/gemini-generate-content';

const MODALITY_DETAIL_KEYS = new Set<string>([
  'promptTokensDetails',
  'cacheTokensDetails',
  'candidatesTokensDetails',
  'toolUsePromptTokensDetails',
]);

const sumModalityTokenCounts = (
  left: readonly GeminiGenerateContentModalityTokenCount[] | undefined,
  right: readonly GeminiGenerateContentModalityTokenCount[] | undefined,
): GeminiGenerateContentModalityTokenCount[] | undefined => {
  if (left === undefined && right === undefined) return undefined;
  const order: string[] = [];
  const totals = new Map<string, number | undefined>();
  const extras: GeminiGenerateContentModalityTokenCount[] = [];

  for (const list of [left, right]) {
    if (list === undefined) continue;
    for (const entry of list) {
      if (entry.modality === undefined) {
        extras.push({ ...entry });
        continue;
      }
      if (!totals.has(entry.modality)) {
        order.push(entry.modality);
        totals.set(entry.modality, entry.tokenCount);
      } else if (entry.tokenCount !== undefined) {
        totals.set(entry.modality, (totals.get(entry.modality) ?? 0) + entry.tokenCount);
      }
    }
  }

  return [
    ...order.map(modality => {
      const tokenCount = totals.get(modality);
      return tokenCount === undefined ? { modality } : { modality, tokenCount };
    }),
    ...extras,
  ];
};

// Combines wire `usageMetadata` across stitched Gemini GenerateContent turns
// (hosted-tool ReAct loops). Single-turn reports pass through verbatim;
// multi-turn sums accumulate every numeric token bucket and merge modality
// breakdown arrays without dropping unknown numeric fields.
export const sumGeminiGenerateContentUsage = (
  left: GeminiGenerateContentUsageMetadata | null | undefined,
  right: GeminiGenerateContentUsageMetadata | null | undefined,
): GeminiGenerateContentUsageMetadata | undefined => {
  if (left == null) return right ?? undefined;
  if (right == null) return left;

  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const merged: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);

  for (const key of keys) {
    const leftVal = leftRecord[key];
    const rightVal = rightRecord[key];
    if (MODALITY_DETAIL_KEYS.has(key)) {
      const summed = sumModalityTokenCounts(
        Array.isArray(leftVal) ? (leftVal as GeminiGenerateContentModalityTokenCount[]) : undefined,
        Array.isArray(rightVal) ? (rightVal as GeminiGenerateContentModalityTokenCount[]) : undefined,
      );
      if (summed !== undefined) merged[key] = summed;
    } else if (typeof leftVal === 'number' || typeof rightVal === 'number') {
      merged[key] = (typeof leftVal === 'number' ? leftVal : 0) + (typeof rightVal === 'number' ? rightVal : 0);
    } else if (rightVal !== undefined) {
      merged[key] = rightVal;
    } else if (leftVal !== undefined) {
      merged[key] = leftVal;
    }
  }

  return merged as GeminiGenerateContentUsageMetadata;
};

// Gemini's usage buckets add up as
//   totalTokenCount = promptTokenCount + candidatesTokenCount + toolUsePromptTokenCount + thoughtsTokenCount
// with `promptTokenCount` already including the cached prefix, and
// `candidatesTokenCount` excluding thoughts. Tool-execution results are billed
// as ordinary input, so the billable input is prompt + tool-use prompt.
// https://ai.google.dev/api/generate-content#UsageMetadata
const billableUsageFromGeminiGenerateContentUsage = (
  usage: GeminiGenerateContentUsageMetadata,
): BillableUsage | null => {
  if (usage.promptTokenCount === undefined && usage.candidatesTokenCount === undefined) return null;
  const prompt = usage.promptTokenCount ?? 0;
  const toolUsePrompt = usage.toolUsePromptTokenCount ?? 0;
  const { input, cacheRead } = splitInclusiveInputTokens(prompt + toolUsePrompt, usage.cachedContentTokenCount, undefined);
  // Thoughts are billed at the output rate, so the billable output is the sum
  // of both buckets — the same inclusive convention the other protocols use
  // for their reasoning tokens.
  const output = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);
  const tier = billableServiceTier(usage.serviceTier);
  return {
    input,
    cacheRead,
    // Gemini bills cache storage separately from tokens and reports no
    // cache-write bucket on the response, so there is nothing to price here.
    cacheWrite: 0,
    cacheWrite1h: 0,
    output,
    ...(tier !== null ? { tier } : {}),
  };
};

// `usageMetadata` is cumulative: every chunk of a stream carries the running
// totals, and the terminal chunk carries the final ones. Reporting each
// non-null reading lets the gateway's last-writer-wins bookkeeping land on the
// terminal figure.
const billableUsageFromGeminiGenerateContentEvent = (event: GeminiGenerateContentStreamEvent): BillableUsage | null =>
  isGeminiGenerateContentErrorEvent(event) || event.usageMetadata === undefined ? null : billableUsageFromGeminiGenerateContentUsage(event.usageMetadata);

export const geminiGenerateContentUsageOptions: MeteringUsageOptions<'geminiGenerateContent'> = {
  createStreamAccumulator: ctx => {
    let latestBillable: BillableUsage | null = null;
    return {
      observe: event => {
        const reported = billableUsageFromGeminiGenerateContentEvent(event);
        if (reported !== null) latestBillable = reported;
      },
      finish: ({ completedNormally }) => {
        if (latestBillable !== null) {
          return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(latestBillable))];
        }
        return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
      },
    };
  },
};

export const createGeminiGenerateContentStreamCompletenessTracker = (): StreamCompletenessTracker<GeminiGenerateContentStreamEvent> => {
  const completion = createGeminiGenerateContentCandidateCompletion();
  let sawTerminal = false;
  return {
    observe: event => {
      if (isGeminiGenerateContentTerminalEvent(event)) {
        sawTerminal = true;
      } else {
        completion.observe(event);
      }
    },
    isComplete: () => sawTerminal || completion.isComplete(),
  };
};
