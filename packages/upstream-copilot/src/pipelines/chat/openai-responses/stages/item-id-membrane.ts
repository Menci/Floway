import { copilotOperationFacts } from '../../../common/facts.ts';
import {
  createStreamItemIdNormalizer,
  normalizeCompactionResult,
  restoreInputItemIds,
} from '../lib/item-id-membrane.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { OpenAIResponsesCompactionResultEx, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

type OpenAIResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

export const createOpenAIResponsesItemIdMembraneStage = <Op extends OpenAIResponsesOp>(
  op: Op,
  name = `copilot:${op === 'openaiResponses' ? 'openai-responses' : 'openai-responses-compact'}:item-id-membrane`,
) => copilotOperationFacts<Op>().defineStage({
  name,
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<Op>>(),
      },
      provides: {
        payload: required<UpstreamPayload<Op>>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<Op>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<Op>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<Op>>(),
    },
  },
  execute: async (facts, scope) => {
    const restored = restoreInputItemIds(facts.payload.input);
    if (!restored.ok) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: {
            body: {
              error: {
                message: restored.error,
                type: 'invalid_request_error',
              },
            },
            source: 'local',
            status: 400,
          },
        },
      };
    }

    const nextPayload = restored.value === facts.payload.input
      ? facts.payload
      : ({ ...facts.payload, input: restored.value } as UpstreamPayload<Op>);
    const back = await scope.next({ ...facts, payload: nextPayload });

    if (back.outcome.kind === 'error') return back;

    if (back.outcome.kind === 'stream') {
      const normalizer = createStreamItemIdNormalizer();
      const wrappedStream = scope.wrapStream(
        back.outcome.stream,
        async function* (inner, producer) {
          const cursor = producer.read(inner);
          for await (const frame of cursor) {
            if (!frame.ok) {
              yield { ok: false as const, error: normalizer.normalizeError(frame.error) };
              return;
            }
            yield {
              ok: true as const,
              value: normalizer.normalize(frame.value as OpenAIResponsesStreamEventEx) as typeof frame.value,
            };
          }
        },
      );
      return {
        ...back,
        outcome: { kind: 'stream', stream: wrappedStream },
      };
    }

    if (op === 'openaiResponsesCompact') {
      return {
        ...back,
        outcome: {
          kind: 'result',
          value: normalizeCompactionResult(back.outcome.value as OpenAIResponsesCompactionResultEx),
        } as UpstreamOutcome<Op>,
      };
    }

    return back;
  },
});
