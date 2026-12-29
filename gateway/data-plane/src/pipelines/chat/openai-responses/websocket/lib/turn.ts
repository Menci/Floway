import {
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  panicHttpStatus,
  type BeginWebSocketJsonTurnResult,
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
import {
  collectBlobFileKeys,
  type OpenAIResponsesWebSocketSession,
} from '../../lib/session/store.ts';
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
  websocketConnectionLimitError,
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
  OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  createGracefulInterruptController,
  protocolOpSpaces,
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

type BeginOk = Extract<BeginWebSocketJsonTurnResult, { readonly ok: true }>;
type FinishWebSocketTurn = BeginOk['finish'];
type HasExpiredWebSocketBlobs = BeginOk['hasExpiredBlobs'];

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
  let finishTurn: FinishWebSocketTurn | null = null;
  let dumpStatus: number | undefined;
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
    dumpStatus = status;
  };

  try {
    const authed = await ctx.scope.services.reauthenticate();
    if (!authed.ok) {
      emitWsError(ctx, authed.failure.status, {
        type: 'authentication_error',
        code: authed.failure.reason,
        message: authed.failure.message,
      });
      return;
    }
    apiKeyId = authed.auth.apiKey.id;

    const startedAt = Date.now();
    const createdAt = Math.floor(startedAt / 1000);
    const gracefulInterrupt = createGracefulInterruptController();
    let turnServices: GatewayServices;
    let hasExpiredBlobs: HasExpiredWebSocketBlobs;
    let requestedModelId: string;
    let payload: CanonicalOpenAIResponsesPayload<TextValue>;
    {
      const began = await ctx.scope.services.beginJsonTurn({
        auth: authed.auth,
        message: consumeMessage(),
        spillSchema: OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
        startedAt,
        gracefulInterrupt: gracefulInterrupt.control,
      });
      if (!began.ok) {
        emitWsError(ctx, 400, formatWebSocketJsonParseError(began.cause));
        return;
      }
      finishTurn = began.finish;
      hasExpiredBlobs = began.hasExpiredBlobs;
      turnServices = began.services;
      dump = turnServices.dump;
      const frame = validateWebSocketCreateFrame(began.value);
      eventId = frame.eventId;
      if (!frame.ok) {
        emitWsError(ctx, frame.status, frame.error, eventId);
        return;
      }
      requestedModelId = frame.modelId;
      payload = frame.payload;
    }

    previousResponseId = payload.previous_response_id ?? undefined;

    const resolvedSession = await resolveSessionInput(payload, turnServices, wsSession);
    if (!resolvedSession.ok) {
      const described = describeOpenAIResponsesSessionError(resolvedSession.error);
      failTurn(described.status, normalizeErrorBody(described.error, described.status));
      dumpStatus = described.status;
      return;
    }

    const { store, hydratedPayload } = resolvedSession.session;
    if (hasExpiredBlobs(() => collectBlobFileKeys(hydratedPayload.input))) {
      turnServices.dump?.error('gateway');
      failTurn(400, websocketConnectionLimitError());
      dumpStatus = 400;
      ctx.close();
      return;
    }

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
      dump?.failed(error);
      dumpStatus = status;
      return;
    }

    if (!res.response.ok) {
      teardownTurnCall();
      emitFailedOperationOutcome(res);
      return;
    }

    reader = ctx.scope.open(res.response.value.body);
    dumpStatus = await deliverWebSocketTurnStream({
      ctx,
      reader,
      turn,
      committer,
      resourceSources,
      requestedModelId,
      eventId,
      dump,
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
    dump?.failed(error);
    dumpStatus = status;
  } finally {
    finishTurn?.({
      ...(dumpStatus !== undefined ? { dumpStatus } : {}),
      collectRetainedBlobKeys: () => wsSession.collectReferencedBlobFileKeys(),
    });
  }
};
