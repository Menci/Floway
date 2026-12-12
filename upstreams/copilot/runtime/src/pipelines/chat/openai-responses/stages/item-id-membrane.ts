import {
  createStreamItemIdState,
  normalizeCompactionResult,
  normalizeStreamEvent,
  restoreInputItemIds,
} from '../lib/item-id-membrane.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  PROTOCOL_OPS,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

export const copilotOpenAIResponsesItemIdMembraneStage = defineStep({
  name: `copilot:${PROTOCOL_OPS.openaiResponses.slug}:apply-item-id-membrane`,
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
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
          yield ok(normalizeStreamEvent(item.value, itemIdState));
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

export const copilotOpenAIResponsesCompactItemIdMembraneStage = defineStep({
  name: `copilot:${PROTOCOL_OPS.openaiResponsesCompact.slug}:apply-item-id-membrane`,
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next({
      ...req,
      payload: restoreInputItemIds(req.payload),
    });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    return {
      ...res,
      response: operationOk(head, normalizeCompactionResult(body)),
    };
  },
});
