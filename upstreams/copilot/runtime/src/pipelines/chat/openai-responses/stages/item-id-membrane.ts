import {
  createStreamItemIdState,
  normalizeCompactionStreamEvent,
  normalizeStreamEvent,
  restoreInputItemIds,
} from '../lib/item-id-membrane.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
  transformStream,
} from '@floway-dev/pipeline';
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
    const itemIdState = createStreamItemIdState();
    const normalized = transformStream(scope, body, (event, ctrl) => {
      ctrl.emit(normalize(event, itemIdState));
    });

    return {
      ...res,
      response: operationOk(head, normalized),
    };
  },
});
