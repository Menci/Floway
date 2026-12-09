import { gatewayHttpSpaces } from '../../../common/space.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import {
  prepareSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../lib/session.ts';
import { err, required } from '@floway-dev/pipeline';
import { upstreamOk } from '@floway-dev/upstream';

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
    response: required,
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, undefined);
    if (!prepared.ok) {
      return {
        response: err(prepared.error),
      };
    }

    const res = await scope.next({
      ...req,
      payload: prepared.prepared.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const { head, value: stream, usageModelKey } = res.response.value;
    return {
      ...res,
      response: upstreamOk(
        head,
        wrapOpenAIResponsesSessionOutputStream(scope, stream, {
          store: prepared.prepared.store,
          wsSession: undefined,
          responseId: createOpenAIResponsesResponseId(),
          originalRequest: originalPayload,
          createdAt: Math.floor(scope.services.startedAt / 1000),
        }),
        usageModelKey,
      ),
    };
  },
});
