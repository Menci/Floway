import {
  decodeInboundWebSocketJson,
  EMPTY_ROUTE_PLUGIN_ANCHORS,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  panicHttpStatus,
  type ConnectionInboundPackPool,
  type GatewayServices,
  type WebSocketSessionContext,
  type WebSocketTurnHandle,
} from '../../../../common/index.ts';
import { getCompiledWebSocketTurn } from '../../../../compiled.ts';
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
} from '@floway-dev/pipeline';
import {
  OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import {
  createGracefulInterruptController,
  protocolOpSpaces,
  type ProtocolOperationError,
} from '@floway-dev/upstream';

export const openaiResponsesWebSocketTurnPipeline = compose({
  name: 'gateway:openai-responses-websocket:turn',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
  request: { ...GATEWAY_CORE_REQUEST, action: required },
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    serializeOpenAIResponsesStreamItemsStage,
    ...openaiResponsesRoutingStages(EMPTY_ROUTE_PLUGIN_ANCHORS, 'gateway:openai-responses-websocket'),
    answerOpenAIResponsesWebSocketWarmupStage,
    openaiResponsesDispatchTail,
  ],
});

export const runOpenAIResponsesWebSocketTurn = async (options: {
  readonly ctx: WebSocketSessionContext;
  readonly wsSession: OpenAIResponsesWebSocketSession;
  readonly packPool: ConnectionInboundPackPool;
  readonly consumeMessage: () => WebSocketMessage;
  readonly turn: ActiveOpenAIResponsesTurnState;
}): Promise<void> => {
  const { ctx, wsSession, packPool, consumeMessage, turn } = options;
  const connectionSignal = ctx.scope.signal;
  let eventId: string | undefined;
  let dump: DumpAccumulator | null = null;
  let turnHandle: WebSocketTurnHandle | null = null;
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
    error: ProtocolOperationError<'openaiResponses'>,
  ): void => {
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
    turnHandle = ctx.scope.services.openTurn({
      auth: authed.auth,
      startedAt,
      fileStore: packPool.fileStore,
      gracefulInterrupt: gracefulInterrupt.control,
    });
    const turnServices: GatewayServices = turnHandle.services;
    dump = turnServices.dump;

    let requestedModelId: string;
    let payload: CanonicalOpenAIResponsesPayload<TextValue>;
    {
      const decoded = await decodeInboundWebSocketJson({
        message: consumeMessage(),
        spillSchema: OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
        auth: authed.auth,
        repo: turnServices.gatewayRepo,
        fileStore: ctx.scope.services.fileStore,
        dump,
        signal: turnServices.clientSignal,
      });
      if (!decoded.ok) {
        emitWsError(ctx, 400, formatWebSocketJsonParseError(decoded.cause));
        return;
      }
      if (decoded.offload !== null) {
        packPool.register(decoded.offload);
      }
      const frame = validateWebSocketCreateFrame(decoded.value);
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
    if (packPool.size > 0 && packPool.hasExpiredPack(collectBlobFileKeys(hydratedPayload.input))) {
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

    await turnHandle.execute(
      getCompiledWebSocketTurn({
        dynamicUpstreamDispatch: turnServices.withUpstreamKind !== undefined,
      }),
      {
        'inbound.http.headers': ctx.headers,
        modelId: requestedModelId,
        payload: hydratedPayload,
        action: 'generate',
      },
      {
        onError: emitFailedOperationOutcome,
        onStream: async (reader, turnControl) => {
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
            turnControl,
            failTurn,
            evictPreviousSnapshot,
          });
        },
      },
    );
  } catch (error) {
    if (connectionSignal.aborted) return;
    const status = panicHttpStatus(error);
    failTurn(status, serverErrorEnvelope(error));
    dump?.failed(error);
    dumpStatus = status;
  } finally {
    if (turnHandle !== null) {
      const toDiscard = packPool.size === 0
        ? []
        : packPool.retireUnreferencedPackIds(wsSession.collectReferencedBlobFileKeys());
      turnHandle.finish({
        ...(dumpStatus !== undefined ? { dumpStatus } : {}),
        ...(toDiscard.length > 0 ? { onAllTurnsDrained: () => packPool.discardPacks(toDiscard) } : {}),
      });
    }
  }
};
