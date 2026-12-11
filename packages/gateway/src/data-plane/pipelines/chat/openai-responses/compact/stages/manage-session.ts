import type { GatewayServices } from '../../../../common/index.ts';
import { completeOpenAIResponsesCompaction } from '../../lib/compact.ts';
import { createOpenAIResponsesResponseId } from '../../lib/items.ts';
import {
  persistCompactionOutput,
  resolveSessionInput,
  sessionErrorToOperationError,
} from '../../lib/session.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { operationOk, type ProtocolOperationResult } from '@floway-dev/upstream';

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
    needs: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
  },
  execute: async (req, scope) => {
    const originalPayload = req.payload;
    const resolved = await resolveSessionInput(originalPayload, scope.services);
    if (!resolved.ok) {
      return { response: sessionErrorToOperationError(resolved.error) };
    }

    const res = await scope.next({
      ...req,
      payload: resolved.session.hydratedPayload,
    });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const persisted = await persistCompactionOutput(
      resolved.session.store,
      body,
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
      response: operationOk(head, completed),
    };
  },
});
