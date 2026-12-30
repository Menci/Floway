import {
  ConnectionInboundPackPool,
  createWebSocketSessionStage,
} from '../../../../common/index.ts';
import {
  createOpenAIResponsesResponseId,
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../../lib/items.ts';
import {
  createOpenAIResponsesWebSocketSession,
  type OpenAIResponsesWebSocketSession,
} from '../../lib/session/store.ts';
import {
  serverErrorEnvelope,
  tryParseInterruptControlMessage,
  type OpenAIResponsesWebSocketClientEvent,
} from '../lib/protocol.ts';
import {
  emitWsError,
  type ActiveOpenAIResponsesTurnState,
} from '../lib/stream.ts';
import { runOpenAIResponsesWebSocketTurn } from '../lib/turn.ts';
import type { WebSocketMessage } from '@floway-dev/http';

// Owns WebSocket connection multiplexing, `response.interrupt` routing,
// per-turn framing/decoding, and the connection-scoped inbound offload pack
// pool; payload canonicalization lives in `@floway-dev/protocols/openai-responses`,
// while session storage and target routing stay shared with HTTP in
// `../../lib/session/` and `../../dispatch.ts`.
export const openaiResponsesWebSocketSessionStage = createWebSocketSessionStage({
  name: 'gateway:openai-responses-websocket:session',
  headers: [[OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE]],
  createSession: ctx => {
    const wsSession: OpenAIResponsesWebSocketSession = createOpenAIResponsesWebSocketSession();
    const packPool = new ConnectionInboundPackPool(ctx.scope.services.fileStore);
    ctx.scope.services.onAfterDrain(() => packPool.discardAll());
    const terminalResponseIds = new Set<string>();
    const pendingControlTasks = new Set<Promise<void>>();
    let activeTurn: ActiveOpenAIResponsesTurnState | undefined;
    let turnQueue: Promise<void> = Promise.resolve();

    const handleInterruptMessage = async (
      message: OpenAIResponsesWebSocketClientEvent,
    ): Promise<void> => {
      const eventId = typeof message.event_id === 'string' ? message.event_id : undefined;
      const authed = await ctx.scope.services.reauthenticate();
      if (!authed.ok) {
        emitWsError(ctx, authed.failure.status, {
          type: 'authentication_error',
          code: authed.failure.reason,
          message: authed.failure.message,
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
        const control = tryParseInterruptControlMessage(message);
        if (control !== undefined) {
          const task = handleInterruptMessage(control)
            .catch(error => {
              if (!ctx.scope.signal.aborted) emitWsError(ctx, 500, serverErrorEnvelope(error));
            })
            .finally(() => { pendingControlTasks.delete(task); });
          pendingControlTasks.add(task);
          return;
        }

        // Hold the raw frame in a mutable cell so the turn queue closure
        // releases it as soon as `runOpenAIResponsesWebSocketTurn` consumes it.
        let pendingMessage: WebSocketMessage | null = message;
        turnQueue = turnQueue
          .then(async () => {
            if (ctx.scope.signal.aborted) {
              pendingMessage = null;
              return;
            }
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
                packPool,
                consumeMessage: () => {
                  const next = pendingMessage!;
                  pendingMessage = null;
                  return next;
                },
                turn,
              });
            } finally {
              pendingMessage = null;
              if (activeTurn === turn) activeTurn = undefined;
              if (turn.terminal) terminalResponseIds.add(turn.responseId);
            }
          })
          .catch(error => {
            if (!ctx.scope.signal.aborted) emitWsError(ctx, 500, serverErrorEnvelope(error));
          });
      },
      onClose: async () => {
        await Promise.allSettled([turnQueue, ...pendingControlTasks]);
      },
    };
  },
});
