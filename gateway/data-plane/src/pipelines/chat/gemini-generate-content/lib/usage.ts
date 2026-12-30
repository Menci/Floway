import { tokenUsageFromBillableUsage, type BillableUsage } from '../../../../shared/metering/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import type { StreamCompletenessTracker } from '../../common/index.ts';
import { readFiniteJsonNumber } from '@floway-dev/json-shared';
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
      const count = readFiniteJsonNumber(entry.tokenCount);
      if (!totals.has(entry.modality)) {
        order.push(entry.modality);
        totals.set(entry.modality, count);
      } else if (count !== undefined) {
        totals.set(entry.modality, (totals.get(entry.modality) ?? 0) + count);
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

// Walks wire keys dynamically so unmodeled numeric buckets and latest-turn
// non-numeric metadata survive multi-turn sums.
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
    } else {
      const leftNum = readFiniteJsonNumber(leftVal);
      const rightNum = readFiniteJsonNumber(rightVal);
      if (leftNum !== undefined || rightNum !== undefined) {
        merged[key] = (leftNum ?? 0) + (rightNum ?? 0);
      } else if (rightVal !== undefined) {
        merged[key] = rightVal;
      } else if (leftVal !== undefined) {
        merged[key] = leftVal;
      }
    }
  }

  return merged as GeminiGenerateContentUsageMetadata;
};

const sumImageModalityTokens = (
  details: readonly GeminiGenerateContentModalityTokenCount[] | undefined,
): number => {
  if (details === undefined) return 0;
  let total = 0;
  for (const entry of details) {
    const count = readFiniteJsonNumber(entry.tokenCount);
    if (entry.modality?.toUpperCase() === 'IMAGE' && count !== undefined && count > 0) {
      total += count;
    }
  }
  return total;
};

// Gemini's usage buckets add up as
//   totalTokenCount = promptTokenCount + candidatesTokenCount + toolUsePromptTokenCount + thoughtsTokenCount
// with `promptTokenCount` already including the cached prefix, and
// `candidatesTokenCount` excluding thoughts. Tool-execution results are billed
// as ordinary input, so the billable input is prompt + tool-use prompt.
// Gemini bills text and image input tokens at one unified `input_tokens` rate
// across both chat and image-output models, while generated image output tokens
// carry a distinct rate; therefore only `candidatesTokensDetails` `IMAGE`
// tokens are carved into `outputImage` (`output_image_tokens`).
// https://ai.google.dev/api/generate-content#UsageMetadata
// https://ai.google.dev/gemini-api/docs/pricing
const billableUsageFromGeminiGenerateContentUsage = (
  usage: GeminiGenerateContentUsageMetadata,
): BillableUsage | null => {
  const promptCount = readFiniteJsonNumber(usage.promptTokenCount);
  const candidatesCount = readFiniteJsonNumber(usage.candidatesTokenCount);
  if (promptCount === undefined && candidatesCount === undefined) return null;
  const prompt = promptCount ?? 0;
  const toolUsePrompt = readFiniteJsonNumber(usage.toolUsePromptTokenCount) ?? 0;
  const { input, cacheRead } = splitInclusiveInputTokens(
    prompt + toolUsePrompt,
    readFiniteJsonNumber(usage.cachedContentTokenCount),
    undefined,
  );
  const candidates = candidatesCount ?? 0;
  const outputImage = Math.min(candidates, sumImageModalityTokens(usage.candidatesTokensDetails));
  // Thoughts are billed at the text output rate, so the non-image billable
  // output is the non-image candidate tokens plus thoughts — the same
  // inclusive convention the other protocols use for reasoning tokens.
  const output = (candidates - outputImage) + (readFiniteJsonNumber(usage.thoughtsTokenCount) ?? 0);
  const tier = billableServiceTier(usage.serviceTier);
  return {
    input,
    cacheRead,
    // Gemini bills cache storage separately from tokens and reports no
    // cache-write bucket on the response, so there is nothing to price here.
    cacheWrite: 0,
    cacheWrite1h: 0,
    output,
    ...(outputImage > 0 ? { outputImage } : {}),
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
