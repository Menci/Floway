import {
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  panicHttpStatus,
  type GatewayCoreOutput,
  type GatewayServices,
  type WebSocketSessionContext,
} from '../../../../common/index.ts';
import { getCompiledDataPlane } from '../../../../compiled.ts';
import {
  openaiResponsesDispatchTail,
  openaiResponsesRoutingStages,
  serializeOpenAIResponsesStreamItemsStage,
} from '../../dispatch.ts';
import { extractResponseResourceRequestDefaults } from '../../lib/response-resource.ts';
import type { OpenAIResponsesWebSocketSession } from '../../lib/session/store.ts';
import {
  createOpenAIResponsesTurnCommitter,
  describeOpenAIResponsesSessionError,
  resolveSessionInput,
} from '../../lib/session/turn.ts';
import { answerOpenAIResponsesWebSocketWarmupStage } from '../stages/answer-websocket-warmup.ts';
import {
  errorPayloadFromOperationError,
  formatWebSocketJsonParseError,
  normalizeErrorBody,
  serverErrorEnvelope,
  validateWebSocketCreateFrame,
} from './protocol.ts';
import {
  deliverWebSocketTurnStream,
  emitWsError,
  type ActiveOpenAIResponsesTurnState,
} from './stream.ts';
import type { DumpAccumulator } from '@floway-dev/gateway-dump';
import type { WebSocketMessage } from '@floway-dev/http';
import type { TextValue } from '@floway-dev/json-shared';
import {
  compose,
  getHeader,
  required,
  type StreamReader,
} from '@floway-dev/pipeline';
import {
  OPENAI_RESPONSES_WS_CREATE_SPILL_SCHEMA,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  createGracefulInterruptController,
  protocolOpSpaces,
  type GracefulInterruptController,
  type OperationStreamError,
} from '@floway-dev/upstream';

export const openaiResponsesWebSocketTurnPipeline = compose({
  name: 'gateway:openai-responses-websocket:turn',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
  request: { ...GATEWAY_CORE_REQUEST, action: required },
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    serializeOpenAIResponsesStreamItemsStage,
    ...openaiResponsesRoutingStages('gateway:openai-responses-websocket'),
    answerOpenAIResponsesWebSocketWarmupStage,
    openaiResponsesDispatchTail,
  ],
});

type PreparedWebSocketTurn =
  | {
    readonly ok: true;
    readonly apiKeyId: string;
    readonly eventId: string | undefined;
    readonly modelId: string;
    readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
    readonly createdAt: number;
    readonly gracefulInterrupt: GracefulInterruptController;
    readonly turnServices: GatewayServices;
  }
  | {
    readonly ok: false;
    readonly status: number;
    readonly error: Record<string, unknown>;
    readonly eventId?: string | undefined;
    readonly dump?: DumpAccumulator | null;
  };

// Keeps the raw `WebSocketMessage` scoped to this inner frame so once JSON
// parsing/offloading finishes, the raw frame string or buffer is immediately
// eligible for GC before session hydration, upstream dialing, or streaming.
const prepareWebSocketTurn = async (
  ctx: WebSocketSessionContext,
  consumeMessage: () => WebSocketMessage,
): Promise<PreparedWebSocketTurn> => {
  const authed = await ctx.scope.services.reauthenticate();
  if (!authed.ok) {
    return {
      ok: false,
      status: authed.failure.status,
      error: {
        type: 'authentication_error',
        code: authed.failure.reason,
        message: authed.failure.message,
      },
    };
  }

  const startedAt = Date.now();
  const createdAt = Math.floor(startedAt / 1000);
  const gracefulInterrupt = createGracefulInterruptController();
  const began = await ctx.scope.services.beginJsonTurn({
    auth: authed.auth,
    message: consumeMessage(),
    spillSchema: OPENAI_RESPONSES_WS_CREATE_SPILL_SCHEMA,
    startedAt,
    gracefulInterrupt: gracefulInterrupt.control,
  });
  if (!began.ok) {
    return {
      ok: false,
      status: 400,
      error: formatWebSocketJsonParseError(began.cause),
    };
  }

  const frame = validateWebSocketCreateFrame(began.value);
  if (!frame.ok) {
    return {
      ok: false,
      status: frame.status,
      error: frame.error,
      eventId: frame.eventId,
      dump: began.services.dump,
    };
  }

  return {
    ok: true,
    apiKeyId: authed.auth.apiKey.id,
    eventId: frame.eventId,
    modelId: frame.modelId,
    payload: frame.payload,
    createdAt,
    gracefulInterrupt,
    turnServices: began.services,
  };
};

// Orchestrates one logical WebSocket `response.create` turn: per-turn
// re-authentication, frame parsing/offloading, shared session hydration,
// shared `webSocketTurn` invocation, WebSocket stream delivery, and post-turn
// retained pack reconciliation.
export const runOpenAIResponsesWebSocketTurn = async (options: {
  readonly ctx: WebSocketSessionContext;
  readonly wsSession: OpenAIResponsesWebSocketSession;
  readonly consumeMessage: () => WebSocketMessage;
  readonly turn: ActiveOpenAIResponsesTurnState;
}): Promise<void> => {
  const { ctx, wsSession, consumeMessage, turn } = options;
  const connectionSignal = ctx.scope.signal;
  let eventId: string | undefined;
  let dump: DumpAccumulator | null = null;
  let dumpPersisted = false;
  let apiKeyId: string | undefined;
  let previousResponseId: string | undefined;

  const persistDump = (status: number): void => {
    if (dump === null || dumpPersisted) return;
    dumpPersisted = true;
    ctx.scope.services.persistTurnDump(dump, status);
  };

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
    persistDump(status);
  };

  try {
    const prepared = await prepareWebSocketTurn(ctx, consumeMessage);
    if (!prepared.ok) {
      eventId = prepared.eventId;
      dump = prepared.dump ?? null;
      emitWsError(ctx, prepared.status, prepared.error, eventId);
      return;
    }

    apiKeyId = prepared.apiKeyId;
    eventId = prepared.eventId;
    dump = prepared.turnServices.dump;
    const {
      modelId: requestedModelId,
      payload,
      createdAt,
      gracefulInterrupt,
      turnServices,
    } = prepared;
    previousResponseId = payload.previous_response_id ?? undefined;

    const resolvedSession = await resolveSessionInput(payload, turnServices, wsSession);
    if (!resolvedSession.ok) {
      const described = describeOpenAIResponsesSessionError(resolvedSession.error);
      failTurn(described.status, normalizeErrorBody(described.error, described.status));
      persistDump(described.status);
      return;
    }

    const { store, hydratedPayload } = resolvedSession.session;
    const committer = createOpenAIResponsesTurnCommitter(store, turn.responseId);
    const resourceSources = {
      request: await extractResponseResourceRequestDefaults(payload, turnServices.fileStore),
      createdAt,
      stored: store.writesDurableState,
    };

    const turnCall = ctx.scope.run(
      getCompiledDataPlane().openaiResponsesWebSocketTurn,
      {
        'inbound.http.headers': ctx.headers,
        modelId: requestedModelId,
        payload: hydratedPayload,
        action: 'generate',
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

    let res: GatewayCoreOutput<'openaiResponses'>;
    try {
      res = await turnCall;
    } catch (error) {
      teardownTurnCall();
      if (connectionSignal.aborted) return;
      const status = panicHttpStatus(error);
      failTurn(status, serverErrorEnvelope(error));
      if (dump !== null) {
        dump.failed(error);
        persistDump(status);
      }
      return;
    }

    if (!res.response.ok) {
      teardownTurnCall();
      emitFailedOperationOutcome(res);
      return;
    }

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
      persistDump,
      gracefulInterrupt,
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
      persistDump(status);
    }
  } finally {
    if (dump !== null && !dumpPersisted) {
      ctx.scope.services.discardTurnDump(dump);
    }
    ctx.scope.services.reconcileRetainedPacks(() => wsSession.collectReferencedBlobFileKeys());
  }
};
