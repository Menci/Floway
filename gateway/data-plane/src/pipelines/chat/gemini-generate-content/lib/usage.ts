import { tokenUsageFromBillableUsage } from '../../../../shared/telemetry/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import type { StreamCompletenessTracker } from '../../common/index.ts';
import type { BillableUsage } from '@floway-dev/protocols/common';
import {
  billableUsageFromGeminiGenerateContentEvent,
  createGeminiGenerateContentCandidateCompletion,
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
