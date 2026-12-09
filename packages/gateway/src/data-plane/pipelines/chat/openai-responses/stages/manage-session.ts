import { gatewayHttpSpaces } from '../../../common/space.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import {
  prepareSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../lib/session.ts';
import { carryResources, ok, required } from '@floway-dev/pipeline';

export const openaiResponsesHttpSessionStage = gatewayHttpSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:manage-session',
  request: {
    needs: {
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  shortCircuit: {
    'outbound.http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, undefined);
    if (!prepared.ok) {
      return prepared.outcome;
    }

    const res = await scope.next({
      ...req,
      payload: prepared.prepared.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const wrappedStream = wrapOpenAIResponsesSessionOutputStream(scope, res.response.value, {
      store: prepared.prepared.store,
      wsSession: undefined,
      responseId: createOpenAIResponsesResponseId(),
      originalRequest: originalPayload,
      createdAt: Math.floor(scope.services.startedAt / 1000),
    });
    return {
      ...res,
      response: carryResources(ok(wrappedStream), wrappedStream),
    };
  },
});
