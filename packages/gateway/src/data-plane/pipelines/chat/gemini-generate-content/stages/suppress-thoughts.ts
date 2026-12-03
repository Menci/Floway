import { gatewayOperationFacts } from '../../../common/facts.ts';
import { suppressGeminiThoughtPartsEvent } from '../lib/shaping.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

// Hides thought-summary parts that a translated target surfaced unless the
// caller opted in via `generationConfig.thinkingConfig.includeThoughts`.
// Mounted only on translated Gemini routes; native Gemini upstreams decide
// from the same flag directly.
export const suppressGeminiThoughtPartsStage = gatewayOperationFacts<'geminiGenerateContent'>().defineStage({
  name: 'suppress-thought-parts:gemini-generate-content',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const includeThoughts = facts.payload.generationConfig?.thinkingConfig?.includeThoughts === true;
    const back = await scope.next(facts);
    if (includeThoughts || back.outcome.kind !== 'stream') return back;

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      try {
        for await (const item of cursor) {
          if (!item.ok) {
            yield item;
            return;
          }
          const filtered = suppressGeminiThoughtPartsEvent(item.value);
          if (filtered !== null) yield { ok: true, value: filtered };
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
