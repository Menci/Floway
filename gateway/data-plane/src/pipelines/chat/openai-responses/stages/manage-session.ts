import type { GatewayServices } from '../../../common/index.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import {
  resolveSessionInput,
  sessionErrorToOperationError,
  wrapOpenAIResponsesSessionOutputStream,
} from '../lib/session/turn.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { operationOk, type ProtocolOperationResult } from '@floway-dev/upstream';

export const manageOpenAIResponsesHttpSessionStage = defineStep({
  name: 'gateway:openai-responses:manage-session',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  execute: async (req, scope) => {
    const resolved = await resolveSessionInput(req.payload, scope.services);
    if (!resolved.ok) {
      return { response: sessionErrorToOperationError(resolved.error) };
    }

    const res = await scope.next({
      ...req,
      payload: resolved.session.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const wrappedStream = wrapOpenAIResponsesSessionOutputStream(scope, body, {
      store: resolved.session.store,
      responseId: createOpenAIResponsesResponseId(),
    });
    return {
      ...res,
      response: operationOk(head, wrappedStream),
    };
  },
});
