import {
  createWebSocketSessionStage,
  webSocketMessageText,
  type GatewayWebSocketServices,
} from '../../../../common/index.ts';
import {
  createOpenAIResponsesResponseId,
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../../lib/items.ts';
import {
  createOpenAIResponsesWebSocketSession,
  type OpenAIResponsesWebSocketSession,
} from '../../lib/session-store.ts';
import {
  parseInterruptControlMessage,
  serverErrorEnvelope,
  type OpenAIResponsesWebSocketClientEvent,
} from '../lib/protocol.ts';
import {
  emitWsError,
  runOpenAIResponsesWebSocketTurn,
  type ActiveOpenAIResponsesTurnState,
  type OpenAIResponsesWebSocketTurnPipeline,
} from '../lib/turn.ts';

// Owns strictly WebSocket connection multiplexing, `response.interrupt`
// routing, and per-turn framing; payload canonicalization, session storage,
// and target routing stay shared with HTTP in `../../lib/` and `turnPipeline`.
export const createOpenAIResponsesWebSocketSessionStage = (
  turnPipeline: OpenAIResponsesWebSocketTurnPipeline,
) => createWebSocketSessionStage<GatewayWebSocketServices>({
  name: 'gateway:openai-responses-websocket:session',
  headers: [[OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE]],
  createSession: ctx => {
    const wsSession: OpenAIResponsesWebSocketSession = createOpenAIResponsesWebSocketSession();
    const terminalResponseIds = new Set<string>();
    const pendingControlTasks = new Set<Promise<void>>();
    let activeTurn: ActiveOpenAIResponsesTurnState | undefined;
    let turnQueue: Promise<void> = Promise.resolve();

    const handleInterruptMessage = async (
      message: OpenAIResponsesWebSocketClientEvent,
    ): Promise<void> => {
      const eventId = typeof message.event_id === 'string' ? message.event_id : undefined;
      if ((await ctx.scope.services.reauthenticate()) === null) {
        emitWsError(ctx, 401, {
          type: 'authentication_error',
          code: 'invalid_api_key',
          message: 'Invalid API key.',
        }, eventId);
        return;
      }
      if (
        typeof message.response_id !== 'string'
        || message.response_id.length === 0
        || message.mode !== 'discard_partial_items'
      ) {
        emitWsError(ctx, 400, {
          type: 'invalid_request_error',
          code: 'invalid_request_error',
          message: "response.interrupt requires response_id and mode='discard_partial_items'.",
        }, eventId);
        return;
      }
      if (terminalResponseIds.has(message.response_id)) return;
      if (activeTurn?.responseId === message.response_id && (activeTurn.interrupted || activeTurn.terminal)) return;
      if (
        activeTurn === undefined
        || activeTurn.responseId !== message.response_id
        || !activeTurn.created
        || activeTurn.requestInterrupt === undefined
      ) {
        emitWsError(ctx, 400, {
          type: 'invalid_request_error',
          code: 'response_not_found',
          message: 'The response to interrupt is not active on this connection.',
        }, eventId);
        return;
      }
      activeTurn.requestInterrupt(eventId);
    };

    return {
      onMessage: message => {
        const control = parseInterruptControlMessage(webSocketMessageText(message));
        if (control !== undefined) {
          const task = handleInterruptMessage(control)
            .catch(error => {
              if (!ctx.scope.signal.aborted) emitWsError(ctx, 500, serverErrorEnvelope(error));
            })
            .finally(() => { pendingControlTasks.delete(task); });
          pendingControlTasks.add(task);
          return;
        }

        turnQueue = turnQueue
          .then(async () => {
            if (ctx.scope.signal.aborted) return;
            const turn: ActiveOpenAIResponsesTurnState = {
              responseId: createOpenAIResponsesResponseId(),
              created: false,
              interrupted: false,
              terminal: false,
            };
            activeTurn = turn;
            try {
              await runOpenAIResponsesWebSocketTurn({
                ctx,
                wsSession,
                turnPipeline,
                rawMessage: message,
                turn,
              });
            } finally {
              if (activeTurn === turn) activeTurn = undefined;
              if (turn.terminal) terminalResponseIds.add(turn.responseId);
            }
          })
          .catch(error => {
            if (!ctx.scope.signal.aborted) emitWsError(ctx, 500, serverErrorEnvelope(error));
          });
      },
      onClose: async () => {
        if (ctx.scope.signal.aborted) {
          activeTurn?.cancelUpstream?.();
        }
        await Promise.allSettled([turnQueue, ...pendingControlTasks]);
      },
    };
  },
});
