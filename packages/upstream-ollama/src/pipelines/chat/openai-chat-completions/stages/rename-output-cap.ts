import { ollamaFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamPayload } from '@floway-dev/upstream';

const { defineStage } = ollamaFactsFor<'openaiChatCompletions'>();

/**
 * Ollama's Chat Completions shim reads the output cap from the legacy
 * `max_tokens` field alone and maps it onto the `num_predict` option. It has no
 * `max_completion_tokens` field at all, so the modern spelling is dropped on
 * decode and the caller's cap is silently ignored.
 *
 * Rename whenever the modern spelling is the only one present, regardless of
 * where the payload came from: a payload that also carries `max_tokens` is left
 * untouched, since the caller already stated what Ollama reads.
 *
 * References:
 * - https://github.com/ollama/ollama/blob/9a4b136efefecb51b428d22e79b0f3d15769a1f8/openai/openai.go#L110-L125
 * - https://github.com/ollama/ollama/blob/9a4b136efefecb51b428d22e79b0f3d15769a1f8/openai/openai.go#L753-L755
 */
export const renameOutputCap = defineStage({
  name: 'ollama.openaiChatCompletions.rename-output-cap',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiChatCompletions'>>() },
      provides: { payload: required<UpstreamPayload<'openaiChatCompletions'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { payload } = facts;
    const { max_completion_tokens: cap, ...rest } = payload;
    if (cap === undefined || payload.max_tokens !== undefined) {
      return await scope.next(facts);
    }
    return await scope.next({ ...facts, payload: { ...rest, max_tokens: cap } });
  },
});
