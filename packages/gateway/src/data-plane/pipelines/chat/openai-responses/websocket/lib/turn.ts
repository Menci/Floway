import {
  buildWsErrorFrame,
  createDownstreamSequence,
  errorPayloadFromOperationError,
  extractCreatePayloadSource,
  extractEventId,
  INTERRUPT_UPSTREAM_ABORT_WARNING_MS,
  KEEP_ALIVE_EVENT_TYPE,
  normalizeErrorBody,
  parseClientJsonText,
  serializeWsJson,
  serverErrorEnvelope,
  validateClientMessage,
  WebSocketClientMessageError,
} from './protocol.ts';
import type { DumpAccumulator } from '../../../../../../dump/accumulator.ts';
import {
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  waitForStreamStepOrKeepAlive,
  webSocketMessageBytes,
  webSocketMessageText,
  wsTextMessage,
  type GatewayCoreOutput,
  type GatewayCoreRequest,
  type GatewayServices,
  type GatewayWebSocketServices,
  type WebSocketMessage,
  type WebSocketSessionContext,
} from '../../../../common/index.ts';
import {
  completeOpenAIResponsesEventResource,
  completeResponseResource,
} from '../../lib/response-resource.ts';
import type { OpenAIResponsesWebSocketSession } from '../../lib/session-store.ts';
import {
  createOpenAIResponsesTurnCommitter,
  resolveSessionInput,
} from '../../lib/session.ts';
import {
  getHeader,
  type CompiledPipeline,
  type Result,
  type StreamReader,
} from '@floway-dev/pipeline';
import { eventFrame } from '@floway-dev/protocols/common';
import {
  canonicalizeOpenAIResponsesPayload,
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type ClientOpenAIResponsesStreamEvent,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { OperationStreamError } from '@floway-dev/upstream';

export type OpenAIResponsesWebSocketTurnPipeline = CompiledPipeline<
  GatewayCoreRequest<'openaiResponses'>,
  GatewayCoreOutput<'openaiResponses'>,
  GatewayServices
>;

export interface ActiveOpenAIResponsesTurnState {
  readonly responseId: string;
  created: boolean;
  interrupted: boolean;
  terminal: boolean;
  interruptWaitWarning?: ReturnType<typeof setTimeout> | undefined;
  requestInterrupt?: ((eventId: string | undefined) => void) | undefined;
  cancelUpstream?: (() => void) | undefined;
}

const UTF8_ENCODER = new TextEncoder();

export const emitWsJson = (
  ctx: WebSocketSessionContext<GatewayWebSocketServices>,
  value: unknown,
  eventId?: string,
  dump?: DumpAccumulator | null,
): boolean => {
  const text = serializeWsJson(value, eventId);
  if (!ctx.emit(wsTextMessage(text))) return false;
  dump?.recordSentPayloadBytes(UTF8_ENCODER.encode(text).byteLength);
  return true;
};

export const emitWsError = (
  ctx: WebSocketSessionContext<GatewayWebSocketServices>,
  status: number,
  error: Record<string, unknown>,
  eventId?: string,
  dump?: DumpAccumulator | null,
  retryAfter?: string,
): void => {
  emitWsJson(ctx, buildWsErrorFrame(status, error, retryAfter), eventId, dump);
};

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

    const parsed = parseClientJsonText(webSocketMessageText(rawMessage));
    eventId = extractEventId(parsed);
    const message = validateClientMessage(parsed);
    if (message.type !== 'response.create') {
      failTurn(400, {
        type: 'invalid_request_error',
        code: 'invalid_request_error',
        message: `Unsupported WebSocket event type '${message.type}'.`,
      });
      return;
    }

    const canonical = canonicalizeOpenAIResponsesPayload({
      ...extractCreatePayloadSource(message),
      stream: true,
    });
    if ('error' in canonical) {
      failTurn(400, {
        type: 'invalid_request_error',
        code: canonical.error.code ?? 'invalid_request_error',
        message: canonical.error.message,
        param: canonical.error.param,
      });
      return;
    }

    const { model: requestedModelId, payload } = canonical;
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
      emitFailedOperationOutcome(resolvedSession.outcome);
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
    const teardownTurnCall = (): void => {
      // Cancel the sub-pipeline call before discarding the stream reader so
      // leaf upstream I/O observes `signal.aborted === true` before drain.
      if (!callCancelled) {
        callCancelled = true;
        ctx.scope.cancel(turnCall);
      }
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
    let pendingNext: Promise<IteratorResult<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>> | null = null;
    let terminalEvent: ClientOpenAIResponsesStreamEvent | undefined;
    let lastResponse: OpenAIResponsesResultEx | undefined;
    const pendingItems = new Map<number, string>();
    const completedItems = new Map<number, OpenAIResponsesOutputItemEx>();
    const sequence = createDownstreamSequence();

    let streamed = false;
    let sawSourceFailure = false;
    let completedNormally = false;
    let stoppedByDownstream = false;

    turn.requestInterrupt = (interruptEventId): void => {
      if (turn.interrupted || turn.terminal || !turn.created) return;
      turn.interrupted = true;
      emitWsJson(ctx, {
        type: 'response.interrupt.accepted',
        response_id: turn.responseId,
        sequence_number: sequence.take(),
      }, interruptEventId, dump);
      const interruptRequestedAt = Date.now();
      turn.interruptWaitWarning = setTimeout(() => {
        console.warn('Floway: Responses WebSocket interrupt is still waiting for the upstream stream to stop after abort', {
          responseId: turn.responseId,
          model: requestedModelId,
          waitedMs: Date.now() - interruptRequestedAt,
        });
      }, INTERRUPT_UPSTREAM_ABORT_WARNING_MS);
      if (!callCancelled) {
        callCancelled = true;
        ctx.scope.cancel(turnCall);
      }
    };

    const clearInterruptWarning = (): void => {
      if (turn.interruptWaitWarning !== undefined) {
        clearTimeout(turn.interruptWaitWarning);
        turn.interruptWaitWarning = undefined;
      }
    };

    const withResponseId = (response: OpenAIResponsesResultEx): OpenAIResponsesResultEx => ({
      ...response,
      id: turn.responseId,
    });

    const completeEvent = (event: OpenAIResponsesStreamEventEx): ClientOpenAIResponsesStreamEvent =>
      completeOpenAIResponsesEventResource(event, resourceSources);

    let streamFailed = false;
    try {
      while (true) {
        if (connectionSignal.aborted) {
          stoppedByDownstream = true;
          return;
        }

        pendingNext ??= reader.next();
        let raced;
        try {
          raced = await waitForStreamStepOrKeepAlive(pendingNext, connectionSignal);
        } catch (nextError) {
          pendingNext = null;
          if (turn.interrupted) break;
          throw nextError;
        }

        if (raced.kind === 'aborted') {
          void pendingNext.catch(() => {});
          pendingNext = null;
          stoppedByDownstream = true;
          return;
        }

        if (raced.kind === 'keepalive') {
          if (!streamed) continue;
          if (!emitWsJson(ctx, { type: KEEP_ALIVE_EVENT_TYPE, sequence_number: sequence.take() }, eventId, dump)) {
            stoppedByDownstream = true;
            return;
          }
          continue;
        }

        pendingNext = null;
        if (raced.step.done) {
          completedNormally = true;
          break;
        }

        const item = raced.step.value;
        if (!item.ok) {
          if (turn.interrupted) break;
          if (isAbortedOperationStreamError(item.error) || connectionSignal.aborted) {
            stoppedByDownstream = true;
            return;
          }
          throw operationStreamErrorToError(item.error);
        }

        if (turn.interrupted) break;
        if (terminalEvent !== undefined) continue;

        const rawEvent = item.value;
        let event: ClientOpenAIResponsesStreamEvent;
        if (
          rawEvent.type === 'response.queued'
          || rawEvent.type === 'response.created'
          || rawEvent.type === 'response.in_progress'
        ) {
          event = completeEvent({ ...rawEvent, response: withResponseId(rawEvent.response) });
        } else if (rawEvent.type === 'response.output_item.added') {
          committer.observeOutputItemAdded(rawEvent.item);
          event = rawEvent as ClientOpenAIResponsesStreamEvent;
        } else if (rawEvent.type === 'response.output_item.done') {
          await committer.persistOutputItemDone(rawEvent.item, rawEvent.output_index);
          event = rawEvent as ClientOpenAIResponsesStreamEvent;
        } else if (rawEvent.type === 'response.completed' || rawEvent.type === 'response.incomplete') {
          await committer.commitNormalTerminal(rawEvent.response);
          event = completeEvent({ ...rawEvent, response: withResponseId(rawEvent.response) });
        } else if (rawEvent.type === 'response.failed') {
          event = completeEvent({ ...rawEvent, response: withResponseId(rawEvent.response) });
        } else {
          event = rawEvent as ClientOpenAIResponsesStreamEvent;
        }

        dump?.frame(eventFrame(event));

        if (event.type === 'error' || event.type === 'response.failed') {
          sawSourceFailure = true;
        }
        if ('response' in event && event.response && typeof event.response === 'object') {
          lastResponse = event.response;
        }
        if (event.type === 'response.created') {
          turn.created = true;
        }
        if (event.type === 'response.output_item.added' && typeof event.item.id === 'string') {
          pendingItems.set(event.output_index, event.item.id);
        }
        if (event.type === 'response.output_item.done') {
          pendingItems.delete(event.output_index);
          completedItems.set(event.output_index, event.item);
        }

        if (isOpenAIResponsesTerminalEvent(event)) {
          turn.terminal = true;
          terminalEvent = event;
          continue;
        }

        if (!emitWsJson(ctx, sequence.renumber(event), eventId, dump)) {
          stoppedByDownstream = true;
          return;
        }
        streamed = true;
      }

      clearInterruptWarning();

      if (turn.interrupted && !turn.terminal) {
        teardownTurnCall();
        // https://github.com/openai/codex/blob/12de0e395d3313bc564190d983cb4f5acf0be713/codex-rs/core/tests/suite/pending_input.rs#L1140-L1168
        for (const [outputIndex, itemId] of [...pendingItems].sort(([left], [right]) => left - right)) {
          const interruptedEvent: ClientOpenAIResponsesStreamEvent = {
            type: 'response.output_item.interrupted',
            response_id: turn.responseId,
            item_id: itemId,
            output_index: outputIndex,
            sequence_number: sequence.take(),
          };
          dump?.frame(eventFrame(interruptedEvent));
          if (!emitWsJson(ctx, interruptedEvent, eventId, dump)) {
            stoppedByDownstream = true;
            return;
          }
        }

        await committer.commitInterrupted();

        const output = [...completedItems]
          .sort(([left], [right]) => left - right)
          .map(([, item]) => item);
        const incompleteResponse = completeResponseResource(
          {
            ...lastResponse,
            id: turn.responseId,
            object: lastResponse?.object ?? 'response',
            model: lastResponse?.model ?? requestedModelId,
            status: 'incomplete',
            output,
            error: null,
            incomplete_details: { reason: 'interrupted' },
          },
          {
            request: payload,
            createdAt,
            stored: true,
          },
          true,
        );
        const incompleteEvent: ClientOpenAIResponsesStreamEvent = {
          type: 'response.incomplete',
          sequence_number: sequence.take(),
          response: incompleteResponse,
        };
        dump?.frame(eventFrame(incompleteEvent));
        turn.terminal = true;
        if (!emitWsJson(ctx, incompleteEvent, eventId, dump)) {
          stoppedByDownstream = true;
          return;
        }
        completedNormally = true;
        return;
      }

      if (terminalEvent === undefined && !sawSourceFailure) {
        throw new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
      }

      if (terminalEvent !== undefined) {
        if (!emitWsJson(ctx, sequence.renumber(terminalEvent), eventId, dump)) {
          stoppedByDownstream = true;
          return;
        }
      }
      turn.terminal = true;
    } catch (error) {
      if (pendingNext !== null) void pendingNext.catch(() => {});
      if (connectionSignal.aborted) {
        stoppedByDownstream = true;
        return;
      }
      streamFailed = true;
      failTurn(500, serverErrorEnvelope(error));
      dump?.failed(error);
    } finally {
      clearInterruptWarning();
      turn.requestInterrupt = undefined;
      turn.cancelUpstream = undefined;
      teardownTurnCall();

      const turnEndedFailed = streamFailed || sawSourceFailure || stoppedByDownstream || !completedNormally;
      if (turnEndedFailed) {
        evictPreviousSnapshot();
        if (!streamFailed) {
          dump?.failed(`responses ws turn failed (stopped=${stoppedByDownstream}, source-failed=${sawSourceFailure})`);
        }
      }
      dump?.finalize(turnEndedFailed ? 500 : 200, []);
    }
  } catch (error) {
    if (connectionSignal.aborted) return;
    if (error instanceof WebSocketClientMessageError) {
      failTurn(400, {
        type: 'invalid_request_error',
        code: 'invalid_request_error',
        message: error.message,
      });
      return;
    }
    failTurn(500, serverErrorEnvelope(error));
    if (dump !== null) {
      dump.failed(error);
      dump.finalize(500, []);
    }
  }
};
