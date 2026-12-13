import {
  createStreamItemIdState,
  normalizeCompactionStreamEvent,
  normalizeStreamEvent,
  restoreInputItemIds,
} from '../lib/item-id-membrane.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  PROTOCOL_OPS,
  type OpenAIResponsesAction,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

export const copilotOpenAIResponsesItemIdMembraneStage = defineStep({
  name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}:apply-item-id-membrane`,
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
  },
  execute: async (req, scope) => {
    const normalize = req.action === 'compact' ? normalizeCompactionStreamEvent : normalizeStreamEvent;
    const res = await scope.next({
      ...req,
      payload: restoreInputItemIds(req.payload),
    });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const normalized = createStream(scope, producer => (async function* () {
      const reader = producer.open(body);
      const itemIdState = createStreamItemIdState();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          yield ok(normalize(item.value, itemIdState));
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [body] });

    return {
      ...res,
      response: operationOk(head, normalized),
    };
  },
});
