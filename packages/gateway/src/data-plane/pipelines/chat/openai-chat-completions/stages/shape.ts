import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import {
  normalizeVendorDeepSeekEvent,
  shapeOpenAIChatCompletionsRequest,
} from '../lib/shaping.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export const shapeOpenAIChatCompletionsStage = gatewayOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'shape:openai-chat-completions',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
      provides: {
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const shaped = shapeOpenAIChatCompletionsRequest(facts.payload, facts.candidate);
    const back = await scope.next({ ...facts, payload: shaped });
    if (
      back.outcome.kind !== 'stream'
      || !facts.candidate.model.enabledFlags.includes('vendor-deepseek')
    ) {
      return back;
    }

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      try {
        for await (const item of cursor) {
          if (!item.ok) {
            yield item;
            return;
          }
          yield { ok: true, value: normalizeVendorDeepSeekEvent(item.value) };
        }
      } finally {
        cursor.discard();
      }
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream },
    };
  },
});
