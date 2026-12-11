import { defineSpace, type Space } from '@floway-dev/pipeline';

// Protocol-private request metadata shared exclusively by the two OpenAI
// completions protocols (`openaiChatCompletions` and `openaiCompletions`) so
// `stream_options.include_usage` stays out of global `GatewayRequest`.
export interface OpenAIStreamUsageRequest {
  includeUsage: boolean;
}

export const openaiStreamUsageSpace: Space<OpenAIStreamUsageRequest, Record<never, never>> =
  defineSpace<OpenAIStreamUsageRequest, Record<never, never>>();
