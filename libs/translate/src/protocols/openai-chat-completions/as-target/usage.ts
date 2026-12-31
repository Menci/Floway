import type { IROutputUsage } from '../../../ir/output/types.ts';
import { openAIUsageToIR } from '../../../shared/openai-settings.ts';
import type { OpenAIChatCompletionsUsageEx } from '@floway-dev/protocols/openai-chat-completions';

export const usageToIR = (usage: Partial<OpenAIChatCompletionsUsageEx>): IROutputUsage =>
  openAIUsageToIR(
    usage.prompt_tokens,
    usage.completion_tokens,
    usage.total_tokens,
    usage.prompt_tokens_details,
    usage.completion_tokens_details,
  );
