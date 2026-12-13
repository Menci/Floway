import type { GatewayServices } from '../../../common/index.ts';
import { sessionErrorToOperationError } from '../lib/errors.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import type { DeferredOpenAIResponsesHistory } from '../lib/session/link.ts';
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
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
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
    const resolved = await resolveSessionInput(req.payload, scope.services);
    if (!resolved.ok) {
      return { response: sessionErrorToOperationError(resolved.error) };
    }

    const res = await scope.next({
      ...req,
      payload: resolved.session.hydratedPayload,
    });
    const { 'openaiResponses.stateful.linkTarget': upstreamLinkTarget, ...restRes } = res;
    if (!restRes.response.ok) return restRes;

    const { head, body } = restRes.response.value;
    const wrappedStream = wrapOpenAIResponsesSessionOutputStream(scope, body, {
      store: resolved.session.store,
      responseId: createOpenAIResponsesResponseId(),
      ...(upstreamLinkTarget !== undefined ? { upstreamLinkTarget } : {}),
    });
    return {
      ...restRes,
      response: operationOk(head, wrappedStream),
    };
  },
});

export const manageOpenAIResponsesDeferredHttpSessionStage = defineStep({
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
    const resolved = await resolveSessionInput(req.payload, scope.services, {
      allowDeferredHistory: req.action === 'generate',
    });
    if (!resolved.ok) {
      return { response: sessionErrorToOperationError(resolved.error) };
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
      ...(upstreamLinkTarget !== undefined ? { upstreamLinkTarget } : {}),
    });
    return {
      ...restRes,
      response: operationOk(head, wrappedStream),
    };
  },
});
