import { isJsonObject, isRawNumber } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent, OpenAIChatCompletionsUsage } from '@floway-dev/protocols/openai-chat-completions';

type KimiUsage = OpenAIChatCompletionsUsage & {
  cached_tokens?: unknown;
};

const readFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (isRawNumber(value) && typeof value === 'object' && value !== null && 'rawJSON' in value && typeof value.rawJSON === 'string') {
    const parsed = Number(value.rawJSON);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

// https://platform.kimi.com/docs/api/chat
export const kimiChatEvent = (chunk: OpenAIChatCompletionsStreamEvent): OpenAIChatCompletionsStreamEvent => {
  if (chunk.usage == null) return chunk;
  const extended: KimiUsage = chunk.usage;
  const { cached_tokens: hit, ...rest } = extended;
  const cached = readFiniteNumber(hit);
  if (cached === undefined) return chunk;
  return {
    ...chunk,
    usage: {
      ...rest,
      prompt_tokens_details: {
        ...(isJsonObject(rest.prompt_tokens_details) ? rest.prompt_tokens_details : {}),
        cached_tokens: cached,
      },
    },
  };
};
