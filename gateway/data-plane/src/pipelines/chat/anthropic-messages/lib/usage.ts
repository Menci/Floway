import type { BillableUsage } from '../../../../shared/metering/usage.ts';
import type { MeteringUsageOptions } from '../../../common/index.ts';
import { latestBillableUsage, type StreamCompletenessTracker } from '../../common/index.ts';
import { billableServiceTier } from '@floway-dev/pricing';
import {
  anthropicMessagesUsageSnapshot,
  mergeAnthropicMessagesUsageSnapshot,
  splitAnthropicMessagesCacheCreationTokens,
  type AnthropicMessagesStreamEventEx,
  type AnthropicMessagesUsageSnapshot,
} from '@floway-dev/protocols/anthropic-messages';

// Anthropic reports `input_tokens` exclusive of both cache buckets already,
// and splits cache creation by TTL — the two rates we are billed at.
const billableUsageFromAnthropicMessagesUsage = (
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
  createStreamAccumulator: ({ identity }) => {
    let merged = anthropicMessagesUsageSnapshot();
    return latestBillableUsage(identity, event => {
      if (event.type === 'message_start') {
        merged = anthropicMessagesUsageSnapshot(event.message.usage);
      } else if (event.type === 'message_delta' && event.usage !== undefined) {
        merged = mergeAnthropicMessagesUsageSnapshot(merged, event.usage);
      } else {
        return null;
      }
      return billableUsageFromAnthropicMessagesUsage(merged);
    });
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
