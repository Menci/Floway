import { ollamaFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { FlagId, UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

const { defineStage } = ollamaFactsFor<'openaiResponses'>();

type DeepSeekResponsesPayload = CanonicalOpenAIResponsesPayload & {
  thinking?: { type: 'disabled' };
};

type QwenResponsesPayload = CanonicalOpenAIResponsesPayload & {
  enable_thinking?: boolean;
};

const normalizeResponsesRequest = (
  payload: CanonicalOpenAIResponsesPayload,
  flags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (payload.reasoning?.effort !== 'none') return payload;
  const { reasoning: _reasoning, ...rest } = payload;
  // https://api-docs.deepseek.com/guides/thinking_mode
  if (flags.includes('vendor-deepseek')) {
    const shaped: DeepSeekResponsesPayload = { ...rest, thinking: { type: 'disabled' } };
    return shaped;
  }
  // https://www.alibabacloud.com/help/en/model-studio/deep-thinking
  if (flags.includes('vendor-qwen')) {
    const shaped: QwenResponsesPayload = { ...rest, enable_thinking: false };
    return shaped;
  }
  return payload;
};

export const normalizeResponses = defineStage({
  name: 'ollama.openaiResponses.vendor-normalization',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'openaiResponses'>>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { payload: required<UpstreamPayload<'openaiResponses'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const payload = normalizeResponsesRequest(facts.payload, facts.model.enabledFlags);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});
