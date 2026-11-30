import { fromDeepSeekChatCompletions, toDeepSeekChatCompletions } from './normalize-vendors/deepseek.ts';
import { fromKimiChatCompletions } from './normalize-vendors/kimi.ts';
import { toMistralChatCompletions } from './normalize-vendors/mistral.ts';
import { toQwenChatCompletions } from './normalize-vendors/qwen.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import {
  upstreamFactsFor,
  type FlagId,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
} from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'openaiChatCompletions'>();

type EventNormalizer = (event: OpenAIChatCompletionsStreamEvent) => OpenAIChatCompletionsStreamEvent;

const normalizeOutboundPayload = (
  payload: OpenAIChatCompletionsPayloadEx,
  flags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  const deepseek = flags.includes('vendor-deepseek') ? toDeepSeekChatCompletions(payload) : payload;
  const qwen = flags.includes('vendor-qwen') ? toQwenChatCompletions(deepseek) : deepseek;
  return flags.includes('vendor-mistral') ? toMistralChatCompletions(qwen) : qwen;
};

const inboundEventNormalizer = (flags: readonly FlagId[]): EventNormalizer | undefined => {
  const deepseek = flags.includes('vendor-deepseek');
  const kimi = flags.includes('vendor-kimi');
  if (deepseek && kimi) return event => fromDeepSeekChatCompletions(fromKimiChatCompletions(event));
  if (deepseek) return fromDeepSeekChatCompletions;
  if (kimi) return fromKimiChatCompletions;
  return undefined;
};

export const normalizeAzureOpenAIChatCompletionsVendors = defineStage({
  name: 'azure.openaiChatCompletions.normalize-vendors',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      provides: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      consumes: [],
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const flags = facts.model.enabledFlags;
    const payload = normalizeOutboundPayload(facts.payload, flags);
    const back = await scope.next(payload === facts.payload ? facts : { ...facts, payload });
    const normalize = inboundEventNormalizer(flags);
    if (back.outcome.kind !== 'stream' || normalize === undefined) return back;
    const stream = scope.wrapStream(back.outcome.stream, async function* (source, producer) {
      for await (const item of producer.read(source)) {
        if (!item.ok) {
          yield item;
          return;
        }
        const value = normalize(item.value);
        yield value === item.value ? item : { ok: true, value };
      }
    });
    return { ...back, outcome: { ...back.outcome, stream } };
  },
});
