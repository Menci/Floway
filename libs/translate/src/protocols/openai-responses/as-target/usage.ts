import type { IROutputUsage } from '../../../ir/output/types.ts';
import {
  openAIUsageToIR,
  type OpenAIInputUsageDetails,
  type OpenAIOutputUsageDetails,
} from '../../../shared/openai-settings.ts';
import type { MaybeRaw } from '@floway-dev/json-shared';

// The usage fields read here: the protocol usage plus the modality and cache-creation counts that compatible upstreams add.
interface OpenAIResponsesUsageFields {
  input_tokens?: MaybeRaw<number>;
  output_tokens?: MaybeRaw<number>;
  total_tokens?: MaybeRaw<number>;
  input_tokens_details?: OpenAIInputUsageDetails;
  output_tokens_details?: OpenAIOutputUsageDetails;
}

export const usageToIR = (usage: OpenAIResponsesUsageFields): IROutputUsage =>
  openAIUsageToIR(
    usage.input_tokens,
    usage.output_tokens,
    usage.total_tokens,
    usage.input_tokens_details,
    usage.output_tokens_details,
  );
