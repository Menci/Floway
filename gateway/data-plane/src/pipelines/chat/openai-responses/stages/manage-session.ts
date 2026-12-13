import type {
  DeferredOpenAIResponsesHistory,
  GatewayServices,
} from '../../../common/index.ts';
import { openaiResponsesSessionErrorToOperationError } from '../lib/errors.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import {
  resolveSessionInput,
  wrapOpenAIResponsesSessionOutputStream,
} from '../lib/session/turn.ts';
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
  type OpenAIResponsesUpstreamLinkTarget,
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
      'openaiResponses.stateful.deferredHistory': optional<DeferredOpenAIResponsesHistory>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
      'openaiResponses.stateful.linkTarget': optional<OpenAIResponsesUpstreamLinkTarget>(),
    },
    consumes: ['openaiResponses.stateful.linkTarget'],
    provides: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  execute: async (req, scope) => {
    const allowDeferredHistory = req.action === 'generate';
    const resolved = await resolveSessionInput(req.payload, scope.services, {
      allowDeferredHistory,
    });
    if (!resolved.ok) {
      return { response: openaiResponsesSessionErrorToOperationError(resolved.error) };
    }

    const res = await scope.next({
      ...req,
      payload: resolved.session.hydratedPayload,
      ...(resolved.session.deferredHistory !== undefined
        ? { 'openaiResponses.stateful.deferredHistory': resolved.session.deferredHistory }
        : {}),
    });
    const { 'openaiResponses.stateful.linkTarget': upstreamLinkTarget, ...restRes } = res;
    if (!restRes.response.ok) return restRes;

    const { head, body } = restRes.response.value;
    const wrappedStream = wrapOpenAIResponsesSessionOutputStream(scope, body, {
      store: resolved.session.store,
      responseId: createOpenAIResponsesResponseId(),
      inputRequiresExpandedFutureHistory: resolved.session.inputRequiresExpandedFutureHistory,
      ...(upstreamLinkTarget !== undefined ? { upstreamLinkTarget } : {}),
    });
    return {
      ...restRes,
      response: operationOk(head, wrappedStream),
    };
  },
});
