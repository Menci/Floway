import { deepSeekChatEvent, deepSeekChatRequest } from './vendor-normalization/deepseek.ts';
import { kimiChatEvent } from './vendor-normalization/kimi.ts';
import { mistralChatRequest } from './vendor-normalization/mistral.ts';
import { qwenChatRequest } from './vendor-normalization/qwen.ts';
import { ollamaFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { FlagId, UpstreamModelSnapshot, UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

const { defineStage } = ollamaFactsFor<'openaiChatCompletions'>();

const normalizeChatRequest = (
  payload: UpstreamPayload<'openaiChatCompletions'>,
  flags: readonly FlagId[],
): UpstreamPayload<'openaiChatCompletions'> => {
  let next = payload;
  if (flags.includes('vendor-deepseek')) next = deepSeekChatRequest(next);
  if (flags.includes('vendor-qwen')) next = qwenChatRequest(next);
  if (flags.includes('vendor-mistral')) next = mistralChatRequest(next);
  return next;
};

export const normalizeChatCompletions = defineStage({
  name: 'ollama.openaiChatCompletions.vendor-normalization',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<UpstreamPayload<'openaiChatCompletions'>>() },
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiChatCompletions'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const flags = facts.model.enabledFlags;
    const payload = normalizeChatRequest(facts.payload, flags);
    const answer = await scope.next(payload === facts.payload ? facts : { ...facts, payload });
    const { outcome } = answer;
    const kimi = flags.includes('vendor-kimi');
    const deepSeek = flags.includes('vendor-deepseek');
    if (outcome.kind !== 'stream' || (!kimi && !deepSeek)) return answer;
    const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
      for await (const item of producer.read(source)) {
        if (!item.ok) {
          yield item;
          return;
        }
        const kimiEvent = kimi ? kimiChatEvent(item.value) : item.value;
        const value = deepSeek ? deepSeekChatEvent(kimiEvent) : kimiEvent;
        yield value === item.value ? item : { ok: true, value };
      }
    });
    return { ...answer, outcome: { ...outcome, stream } };
  },
});
