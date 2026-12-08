import { gatewayHttpSpaces } from '../../../common/space.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import {
  prepareSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../lib/session.ts';
import { err, ok, required } from '@floway-dev/pipeline';

export const openaiResponsesHttpSessionStage = gatewayHttpSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:manage-session',
  request: {
    needs: {
      payload: required,
      delivery: required,
    },
    provides: {
      payload: required,
    },
  },
  response: {
    needs: {
      'upstream.head': required,
      response: required,
    },
    provides: {
      response: required,
    },
  },
  shortCircuit: {
    'upstream.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, undefined);
    if (!prepared.ok) {
      return {
        'upstream.head': null,
        response: err(prepared.error),
      };
    }

    const res = await scope.next({
      ...req,
      payload: prepared.prepared.hydratedPayload,
    });
    if (!res.response.ok) return res;

    return {
      ...res,
      response: ok(wrapOpenAIResponsesSessionOutputStream(scope, res.response.value, {
        store: prepared.prepared.store,
        wsSession: undefined,
        responseId: createOpenAIResponsesResponseId(),
        originalRequest: originalPayload,
        createdAt: req.delivery.createdAt,
      })),
    };
  },
});
