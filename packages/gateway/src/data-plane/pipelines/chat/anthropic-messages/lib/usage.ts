import { tokenUsageFromBillableUsage } from '../../../../shared/telemetry/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import type { StreamCompletenessTracker } from '../../common/index.ts';
import {
  anthropicMessagesUsageSnapshot,
  mergeAnthropicMessagesUsageSnapshot,
  splitAnthropicMessagesCacheCreationTokens,
  type AnthropicMessagesStreamEventEx,
  type AnthropicMessagesUsageSnapshot,
} from '@floway-dev/protocols/anthropic-messages';
import { billableServiceTier, type BillableUsage } from '@floway-dev/protocols/common';

// Anthropic reports `input_tokens` exclusive of both cache buckets already,
// and splits cache creation by TTL — the two rates we are billed at.
export const billableUsageFromAnthropicMessagesUsage = (
  usage: AnthropicMessagesUsageSnapshot,
): BillableUsage | null => {
  if (usage.input_tokens === undefined && usage.output_tokens === undefined) return null;
  const { cacheWrite, cacheWrite1h } = splitAnthropicMessagesCacheCreationTokens(usage);
  const tier = billableServiceTier(usage.speed) ?? billableServiceTier(usage.service_tier);
  return {
    input: usage.input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    cacheWrite,
    cacheWrite1h,
    output: usage.output_tokens ?? 0,
    ...(tier !== null ? { tier } : {}),
  };
};

export const anthropicMessagesUsageOptions: MeteringUsageOptions<'anthropicMessages'> = {
  createStreamAccumulator: ctx => {
    let merged = anthropicMessagesUsageSnapshot();
    let latestBillable: BillableUsage | null = null;

    return {
      observe: event => {
        if (event.type === 'message_start') {
          merged = anthropicMessagesUsageSnapshot(event.message.usage);
          const reported = billableUsageFromAnthropicMessagesUsage(merged);
          if (reported !== null) latestBillable = reported;
        } else if (event.type === 'message_delta' && event.usage !== undefined) {
          merged = mergeAnthropicMessagesUsageSnapshot(merged, event.usage);
          const reported = billableUsageFromAnthropicMessagesUsage(merged);
          if (reported !== null) latestBillable = reported;
        }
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

export const createAnthropicMessagesStreamCompletenessTracker = (): StreamCompletenessTracker<AnthropicMessagesStreamEventEx> => {
  let complete = false;
  return {
    observe: event => {
      if (event.type === 'message_stop' || event.type === 'error') {
        complete = true;
      }
    },
    isComplete: () => complete,
  };
};
