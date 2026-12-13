import type { GatewayServices } from '../../../common/index.ts';
import { sessionErrorToOperationError } from '../lib/errors.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import {
  clearDeferredOpenAIResponsesHistory,
  type DeferredOpenAIResponsesHistory,
} from '../lib/mode1.ts';
import {
  resolveSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../lib/session.ts';
import {
  defineStep,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type OpenAIResponsesAction,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

export const manageOpenAIResponsesHttpSessionStage = defineStep({
  name: 'gateway:openai-responses:manage-session',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      deferredHistory: optional<DeferredOpenAIResponsesHistory>(),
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
    const resolved = await resolveSessionInput(req.payload, scope.services, {
      allowDeferredMode1: req.action === 'generate',
    });
    if (!resolved.ok) {
      return { response: sessionErrorToOperationError(resolved.error) };
    }

    const downstreamResponseId = createOpenAIResponsesResponseId();
    let res: Awaited<ReturnType<typeof scope.next>>;
    try {
      res = await scope.next({
        ...req,
        payload: resolved.session.hydratedPayload,
        ...(resolved.session.deferredHistory !== undefined
          ? { deferredHistory: resolved.session.deferredHistory }
          : {}),
      });
    } finally {
      clearDeferredOpenAIResponsesHistory(scope.services);
    }
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const wrappedStream = wrapOpenAIResponsesSessionOutputStream(scope, body, {
      store: resolved.session.store,
      responseId: downstreamResponseId,
    });
    return {
      ...res,
      response: operationOk(head, wrappedStream),
    };
  },
});
