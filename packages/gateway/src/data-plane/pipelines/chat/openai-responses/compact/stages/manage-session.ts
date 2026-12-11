import type { GatewayServices } from '../../../../common/index.ts';
import { completeOpenAIResponsesCompaction } from '../../lib/compact.ts';
import { createOpenAIResponsesResponseId } from '../../lib/items.ts';
import {
  persistCompactionOutput,
  resolveSessionInput,
  sessionErrorToOperationResponse,
} from '../../lib/session.ts';
import { defineStep, ok, required, service, type Result } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  ProtocolOperationError,
  ProtocolResponse,
} from '@floway-dev/upstream';

export const manageOpenAIResponsesCompactSessionStage = defineStep({
  name: 'gateway:openai-responses-compact:manage-session',
  services: service<GatewayServices>(),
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
      response: required<Result<ProtocolResponse<'openaiResponsesCompact'>, ProtocolOperationError<'openaiResponsesCompact'>>>(),
    },
    provides: {
      response: required<Result<ProtocolResponse<'openaiResponsesCompact'>, ProtocolOperationError<'openaiResponsesCompact'>>>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<ProtocolResponse<'openaiResponsesCompact'>, ProtocolOperationError<'openaiResponsesCompact'>>>(),
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const resolved = await resolveSessionInput(originalPayload, scope.services);
    if (!resolved.ok) {
      return sessionErrorToOperationResponse(resolved.error);
    }

    const res = await scope.next({
      ...req,
      payload: resolved.session.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const persisted = await persistCompactionOutput(
      resolved.session.store,
      res.response.value,
      createOpenAIResponsesResponseId(),
    );
    if ('status' in persisted && persisted.status === 'failed') {
      scope.services.dump?.failed('compact envelope status=failed');
    }
    const completed = completeOpenAIResponsesCompaction(
      persisted,
      Math.floor(scope.services.startedAt / 1000),
    );
    return {
      ...res,
      response: ok(completed),
    };
  },
});
