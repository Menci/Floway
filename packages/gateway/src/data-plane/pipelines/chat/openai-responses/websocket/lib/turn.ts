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
import type { DumpAccumulator } from '../../../../../../dump/accumulator.ts';
import {
  webSocketMessageBytes,
  webSocketMessageText,
  type GatewayCoreOutput,
  type GatewayCoreRequest,
  type GatewayServices,
  type GatewayWebSocketServices,
  type WebSocketMessage,
  type WebSocketSessionContext,
} from '../../../../common/index.ts';
import type { OpenAIResponsesWebSocketSession } from '../../lib/session-store.ts';
import {
  createOpenAIResponsesTurnCommitter,
  describeOpenAIResponsesSessionError,
  resolveSessionInput,
} from '../../lib/session.ts';
import {
  getHeader,
  type CompiledPipeline,
  type StreamReader,
} from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { OperationStreamError } from '@floway-dev/upstream';

export { emitWsError, type ActiveOpenAIResponsesTurnState };

export type OpenAIResponsesWebSocketTurnPipeline = CompiledPipeline<
  GatewayCoreRequest<'openaiResponses'>,
  GatewayCoreOutput<'openaiResponses'>,
  GatewayServices
>;

// Orchestrates one logical WebSocket `response.create` turn: per-turn
// re-authentication, frame parsing, shared session hydration, shared
// `turnPipeline` invocation, and WebSocket stream delivery.
export const runOpenAIResponsesWebSocketTurn = async (options: {
  readonly ctx: WebSocketSessionContext<GatewayWebSocketServices>;
  readonly wsSession: OpenAIResponsesWebSocketSession;
  readonly turnPipeline: OpenAIResponsesWebSocketTurnPipeline;
  readonly rawMessage: WebSocketMessage;
  readonly turn: ActiveOpenAIResponsesTurnState;
}): Promise<void> => {
  const { ctx, wsSession, turnPipeline, rawMessage, turn } = options;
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
    const headResult = outcome['outbound.http.head'];
    if (!headResult.ok) {
      throw new Error(`Invariant broken: ${error.kind} WebSocket operation error arrived without outbound.http.head`);
    }
    const { status, headers } = headResult.value;
    const retryAfter = getHeader(headers, 'retry-after');
    const errorBody = normalizeErrorBody(errorPayloadFromOperationError(error), status);
    failTurn(status, errorBody, retryAfter);
    dump?.finalize(status, []);
  };

  try {
    const requestBytes = webSocketMessageBytes(rawMessage);
    const authed = await ctx.scope.services.reauthenticate();
    if (authed === null) {
      failTurn(401, {
        type: 'authentication_error',
        code: 'invalid_api_key',
        message: 'Invalid API key.',
      });
      return;
    }
    apiKeyId = authed.apiKey.id;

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
    dump = ctx.scope.services.createTurnDump(authed, requestBytes, startedAt);
    const turnServices = ctx.scope.services.createTurnServices({
      auth: authed,
      startedAt,
      dump,
    });

    const resolvedSession = await resolveSessionInput(payload, turnServices, wsSession);
    if (!resolvedSession.ok) {
      const described = describeOpenAIResponsesSessionError(resolvedSession.error);
      failTurn(described.status, normalizeErrorBody(described.error, described.status));
      dump?.finalize(described.status, []);
      return;
    }

    const { store, hydratedPayload } = resolvedSession.session;
    const committer = createOpenAIResponsesTurnCommitter(store, turn.responseId);
    const resourceSources = {
      request: payload,
      createdAt,
      stored: store.writesState,
    };

    const turnCall = ctx.scope.run(
      turnPipeline,
      {
        'inbound.http.headers': ctx.headers,
        modelId: requestedModelId,
        payload: hydratedPayload,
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
      // Pre-header internal panics preserve HTTP status 500 on WebSocket.
      failTurn(500, serverErrorEnvelope(error));
      dump?.failed(error);
      dump?.finalize(500, []);
      return;
    }

    if (!res.response.ok) {
      teardownTurnCall();
      emitFailedOperationOutcome(res);
      return;
    }

    reader = ctx.scope.open(res.response.value);
    await deliverWebSocketTurnStream({
      ctx,
      reader,
      turn,
      committer,
      resourceSources,
      requestedModelId,
      payload,
      createdAt,
      eventId,
      dump,
      cancelTurnCall,
      teardownTurnCall,
      failTurn,
      evictPreviousSnapshot,
    });
  } catch (error) {
    if (connectionSignal.aborted) return;
    failTurn(500, serverErrorEnvelope(error));
    if (dump !== null) {
      dump.failed(error);
      dump.finalize(500, []);
    }
  }
};
