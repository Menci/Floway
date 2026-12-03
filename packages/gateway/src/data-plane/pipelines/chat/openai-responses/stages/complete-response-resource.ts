import type { GatewayServices } from '../../../common/services.ts';
import type {
  ChatDeliveryRequestFacts,
  ChatResponseFacts,
} from '../../common/facts.ts';
import { completeResponseResource } from '../lib/response-resource.ts';
import { required, type FactSpace } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesTerminalEvent,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const createCompleteResponseResourceStage = <
  Delivery extends { readonly createdAt: number },
>(
  space: FactSpace<
    ChatDeliveryRequestFacts<'openaiResponses', Delivery>,
    ChatResponseFacts<'openaiResponses'>,
    GatewayServices
  >,
) => space.defineStage({
  name: 'openai-responses:complete-response-resource',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        delivery: required<Delivery>(),
      },
      consumes: ['delivery'],
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const { delivery, ...forward } = facts;
    const back = await scope.next(forward);
    if (back.outcome.kind !== 'stream') return back;

    const stored = scope.services.wsSession !== undefined
      ? true
      : (scope.services.auth.apiKey.openaiResponsesRetentionSeconds !== 0 && facts.payload.store !== false);
    const completionOptions = {
      request: facts.payload,
      createdAt: delivery.createdAt,
      stored,
    };

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      try {
        for await (const item of cursor) {
          if (!item.ok) {
            const err = item.error;
            if (
              err.kind === 'protocol'
              && err.event !== undefined
              && isJsonObject(err.event.failed)
              && isJsonObject(err.event.failed.response)
            ) {
              const completed = completeResponseResource(
                err.event.failed.response as unknown as OpenAIResponsesResultEx,
                completionOptions,
                true,
              );
              yield {
                ok: false,
                error: {
                  ...err,
                  event: {
                    ...err.event,
                    failed: {
                      ...err.event.failed,
                      response: completed,
                    },
                  },
                },
              };
              return;
            }
            yield item;
            return;
          }

          const event = item.value;
          if ('response' in event) {
            yield {
              ok: true,
              value: {
                ...event,
                response: completeResponseResource(
                  event.response,
                  completionOptions,
                  isOpenAIResponsesTerminalEvent(event),
                ),
              },
            };
          } else {
            yield item;
          }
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
