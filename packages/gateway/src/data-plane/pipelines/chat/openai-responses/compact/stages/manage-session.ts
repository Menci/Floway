import type { GatewayServices } from '../../../../common/index.ts';
import { createOpenAIResponsesResponseId } from '../../lib/items.ts';
import {
  persistCompactionOutput,
  resolveSessionInput,
} from '../../lib/session.ts';
import { defineStep, ok, required, service, type Result } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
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
      response: required<Result<UpstreamProtocolResponse<'openaiResponsesCompact'>, UpstreamOperationError<'openaiResponsesCompact'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponsesCompact'>, UpstreamOperationError<'openaiResponsesCompact'>>>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'openaiResponsesCompact'>, UpstreamOperationError<'openaiResponsesCompact'>>>(),
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const resolved = await resolveSessionInput(originalPayload, scope.services, undefined);
    if (!resolved.ok) {
      return resolved.outcome;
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
    return {
      ...res,
      response: ok(persisted),
    };
  },
});
