import {
  errorPayloadFromOperationError,
  normalizeErrorBody,
  parseWebSocketCreateFrame,
  serverErrorEnvelope,
} from './protocol.ts';
import {
  deliverWebSocketTurnStream,
  emitWsError,
  type ActiveOpenAIResponsesTurnState,
} from './stream.ts';
import {
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  panicHttpStatus,
  webSocketMessageBytes,
  webSocketMessageText,
  type GatewayCoreOutput,
  type WebSocketMessage,
  type WebSocketSessionContext,
} from '../../../../common/index.ts';
import { getCompiledDataPlane } from '../../../../compiled.ts';
import { chatTranslationSpace } from '../../../common/index.ts';
import {
  openaiResponsesDispatchTail,
  openaiResponsesGenerateRoutingStages,
  serializeOpenAIResponsesStreamItemsStage,
} from '../../dispatch.ts';
import { describeOpenAIResponsesSessionError } from '../../lib/errors.ts';
import { extractResponseResourceRequestDefaults } from '../../lib/response-resource.ts';
import { openaiResponsesSessionSpace } from '../../lib/session/link.ts';
import type { OpenAIResponsesWebSocketSession } from '../../lib/session/store.ts';
import {
  createOpenAIResponsesTurnCommitter,
  resolveSessionInput,
} from '../../lib/session/turn.ts';
import { resolveOpenAIResponsesDeferredHistoryStage } from '../../stages/resolve-deferred-history.ts';
import { answerOpenAIResponsesWebSocketWarmupStage } from '../stages/answer-websocket-warmup.ts';
import type { DumpAccumulator } from '@floway-dev/gateway-dump';
import {
  compose,
  getHeader,
  optional,
  required,
  type StreamReader,
} from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  protocolOpSpaces,
  type OpenAIResponsesUpstreamLinkTarget,
  type OperationStreamError,
} from '@floway-dev/upstream';

export const openaiResponsesWebSocketTurnPipeline = compose({
  name: 'gateway:openai-responses-websocket:turn',
  spaces: [
    gatewaySpace,
    protocolOpSpaces.openaiResponses,
    chatTranslationSpace,
    openaiResponsesSessionSpace,
  ],
  request: {
    ...GATEWAY_CORE_REQUEST,
    action: required,
    'openaiResponses.stateful.deferredHistory': optional,
  },
  response: {
    ...GATEWAY_CORE_RESPONSE,
    'openaiResponses.stateful.linkTarget': optional,
  },
  stages: [
    ...openaiResponsesGenerateRoutingStages('gateway:openai-responses-websocket'),
    serializeOpenAIResponsesStreamItemsStage,
    answerOpenAIResponsesWebSocketWarmupStage,
    resolveOpenAIResponsesDeferredHistoryStage,
    openaiResponsesDispatchTail,
  ],
});

// Orchestrates one logical WebSocket `response.create` turn: per-turn
// re-authentication, frame parsing, shared session hydration, shared
// `webSocketTurn` invocation, and WebSocket stream delivery.
export const runOpenAIResponsesWebSocketTurn = async (options: {
  readonly ctx: WebSocketSessionContext;
  readonly wsSession: OpenAIResponsesWebSocketSession;
  readonly rawMessage: WebSocketMessage;
  readonly turn: ActiveOpenAIResponsesTurnState;
}): Promise<void> => {
  const { ctx, wsSession, rawMessage, turn } = options;
  const connectionSignal = ctx.scope.signal;
  let eventId: string | undefined;
  let dump: DumpAccumulator | null = null;
  let apiKeyId: string | undefined;
  let previousResponseId: string | undefined;

  const evictPreviousSnapshot = (): void => {
    if (apiKeyId === undefined || previousResponseId === undefined) return;
    wsSession.evictSnapshot(apiKeyId, previousResponseId);
  };

  const failTurn = (status: number, error: Record<string, unknown>, retryAfter?: string): void => {
    evictPreviousSnapshot();
    emitWsError(ctx, status, error, eventId, dump, retryAfter);
  };

  const emitFailedOperationOutcome = (
    outcome: GatewayCoreOutput<'openaiResponses'>,
  ): void => {
    if (outcome.response.ok) return;
    const error = outcome.response.error;
    if (error.kind === 'aborted') return;
    if (error.kind === 'transport') throw error.error;
    const { status, headers } = error.head;
    const retryAfter = getHeader(headers, 'retry-after');
    const errorBody = normalizeErrorBody(errorPayloadFromOperationError(error), status);
    failTurn(status, errorBody, retryAfter);
    if (dump !== null) ctx.scope.services.persistTurnDump(dump, status);
  };

  try {
    const requestBytes = webSocketMessageBytes(rawMessage);
    const authed = await ctx.scope.services.reauthenticate();
    if (!authed.ok) {
      failTurn(authed.failure.status, {
        type: 'authentication_error',
        code: authed.failure.reason,
        message: authed.failure.message,
      });
      return;
    }
    apiKeyId = authed.auth.apiKey.id;

    const frame = parseWebSocketCreateFrame(webSocketMessageText(rawMessage));
    eventId = frame.eventId;
    if (!frame.ok) {
      failTurn(frame.status, frame.error);
      return;
    }

    const { modelId: requestedModelId, payload } = frame;
    previousResponseId = payload.previous_response_id ?? undefined;
    const startedAt = Date.now();
    const createdAt = Math.floor(startedAt / 1000);
    const turnServices = ctx.scope.services.createTurnServices({
      auth: authed.auth,
      requestBytes,
      startedAt,
    });
    dump = turnServices.dump;

    const resolvedSession = await resolveSessionInput(payload, turnServices, {
      allowDeferredHistory: payload.generate !== false,
      wsSession,
    });
    if (!resolvedSession.ok) {
      const described = describeOpenAIResponsesSessionError(resolvedSession.error);
      failTurn(described.status, normalizeErrorBody(described.error, described.status));
      if (dump !== null) ctx.scope.services.persistTurnDump(dump, described.status);
      return;
    }

    const { store, hydratedPayload, deferredHistory } = resolvedSession.session;
    const resourceSources = {
      request: extractResponseResourceRequestDefaults(payload),
      createdAt,
      stored: store.writesState,
    };

    const turnCall = ctx.scope.run(
      getCompiledDataPlane().openaiResponsesWebSocketTurn,
      {
        'inbound.http.headers': ctx.headers,
        modelId: requestedModelId,
        payload: hydratedPayload,
        action: 'generate',
        ...(deferredHistory !== undefined
          ? { 'openaiResponses.stateful.deferredHistory': deferredHistory }
          : {}),
      },
      turnServices,
    );

    let callCancelled = false;
    let reader: StreamReader<OpenAIResponsesStreamEventEx, OperationStreamError> | null = null;
    const cancelTurnCall = (): void => {
      if (!callCancelled) {
        callCancelled = true;
        ctx.scope.cancel(turnCall);
      }
    };
    const teardownTurnCall = (): void => {
      // Cancel the sub-pipeline call before discarding the stream reader so
      // leaf upstream I/O observes `signal.aborted === true` before drain.
      cancelTurnCall();
      reader?.discard();
    };
    turn.cancelUpstream = teardownTurnCall;

    let res: GatewayCoreOutput<'openaiResponses'> & {
      readonly 'openaiResponses.stateful.linkTarget'?: OpenAIResponsesUpstreamLinkTarget;
    };
    try {
      res = await turnCall;
    } catch (error) {
      teardownTurnCall();
      if (connectionSignal.aborted) return;
      const status = panicHttpStatus(error);
      failTurn(status, serverErrorEnvelope(error));
      if (dump !== null) {
        dump.failed(error);
        ctx.scope.services.persistTurnDump(dump, status);
      }
      return;
    }

    if (!res.response.ok) {
      teardownTurnCall();
      emitFailedOperationOutcome(res);
      return;
    }

    const committer = createOpenAIResponsesTurnCommitter(
      store,
      turn.responseId,
      turnServices.gatewayRepo,
      res['openaiResponses.stateful.linkTarget'],
    );

    reader = ctx.scope.open(res.response.value.body);
    await deliverWebSocketTurnStream({
      ctx,
      reader,
      turn,
      committer,
      resourceSources,
      requestedModelId,
      eventId,
      dump,
      cancelTurnCall,
      teardownTurnCall,
      failTurn,
      evictPreviousSnapshot,
    });
  } catch (error) {
    if (connectionSignal.aborted) return;
    const status = panicHttpStatus(error);
    failTurn(status, serverErrorEnvelope(error));
    if (dump !== null) {
      dump.failed(error);
      ctx.scope.services.persistTurnDump(dump, status);
    }
  }
};
