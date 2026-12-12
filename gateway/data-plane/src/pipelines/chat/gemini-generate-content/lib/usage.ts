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
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';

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
