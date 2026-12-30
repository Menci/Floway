import {
  createStreamKeepAliveWaiter,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  wsTextMessage,
  type WebSocketSessionContext,
} from '../../../../common/index.ts';
import {
  completeOpenAIResponsesEventResource,
  completeResponseResource,
  type ResponseResourceSources,
} from '../../lib/response-resource.ts';
import {
  applyOpenAIResponsesSessionEvent,
  isOpenAIResponsesSessionLifecycleEvent,
  type OpenAIResponsesTurnCommitter,
} from '../../lib/session/turn.ts';
import {
  buildWsErrorFrame,
  createDownstreamSequence,
  INTERRUPT_GRACEFUL_ACK_TIMEOUT_MS,
  INTERRUPT_GRACEFUL_DRAIN_TIMEOUT_MS,
  INTERRUPT_UPSTREAM_ABORT_WARNING_MS,
  KEEP_ALIVE_EVENT_TYPE,
  serializeWsJson,
  serverErrorEnvelope,
} from './protocol.ts';
import type { DumpAccumulator } from '@floway-dev/gateway-dump';
import { readSafeJsonInteger, requireNonNegativeSafeJsonInteger } from '@floway-dev/json-shared';
import type { Result, StreamReader } from '@floway-dev/pipeline';
import { eventFrame } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type ClientOpenAIResponsesStreamEvent,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { GracefulInterruptController, OperationStreamError } from '@floway-dev/upstream';

export interface ActiveOpenAIResponsesTurnState {
  readonly responseId: string;
  created: boolean;
  interrupted: boolean;
  terminal: boolean;
  requestInterrupt?: ((eventId: string | undefined) => void) | undefined;
}

const UTF8_ENCODER = new TextEncoder();

const emitWsJson = (
  ctx: WebSocketSessionContext,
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
  ctx: WebSocketSessionContext,
  status: number,
  error: Record<string, unknown>,
  eventId?: string,
  dump?: DumpAccumulator | null,
  retryAfter?: string,
): void => {
  emitWsJson(ctx, buildWsErrorFrame(status, error, retryAfter), eventId, dump);
};

// WebSocket-only stream delivery: races upstream events against keepalives,
// applies shared session persistence via `applyOpenAIResponsesSessionEvent`,
// handles `response.interrupt` cancellation and incomplete-envelope synthesis,
// and renumbers outbound sequence numbers.
export const deliverWebSocketTurnStream = async (options: {
  readonly ctx: WebSocketSessionContext;
  readonly reader: StreamReader<OpenAIResponsesStreamEventEx, OperationStreamError>;
  readonly turn: ActiveOpenAIResponsesTurnState;
  readonly committer: OpenAIResponsesTurnCommitter;
  readonly resourceSources: ResponseResourceSources;
  readonly requestedModelId: string;
  readonly eventId: string | undefined;
  readonly dump: DumpAccumulator | null;
  readonly gracefulInterrupt: GracefulInterruptController;
  readonly turnControl: {
    readonly abort: () => void;
    readonly retained: boolean;
  };
  readonly failTurn: (status: number, error: Record<string, unknown>, retryAfter?: string) => void;
  readonly evictPreviousSnapshot: () => void;
}): Promise<200 | 499 | 500> => {
  const {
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
  } = options;
  const connectionSignal = ctx.scope.signal;
  const keepAlive = createStreamKeepAliveWaiter<OpenAIResponsesStreamEventEx, OperationStreamError>(connectionSignal);

  let terminalEvent: ClientOpenAIResponsesStreamEvent | undefined;
  let lastResponse: OpenAIResponsesResultEx | undefined;
  const pendingItems = new Map<number, string>();
  const completedItems = new Map<number, OpenAIResponsesOutputItemEx>();
  const sequence = createDownstreamSequence();

  let streamed = false;
  let sawSourceFailure = false;
  let completedNormally = false;
  let stoppedByDownstream = false;
  let streamFailed = false;
  let interruptEventId: string | undefined;
  let interruptAcceptedEmitted = false;
  let hardAborted = false;
  let gracefulTimer: ReturnType<typeof setTimeout> | undefined;
  let interruptWaitWarning: ReturnType<typeof setTimeout> | undefined;

  const clearGracefulTimer = (): void => {
    if (gracefulTimer !== undefined) {
      clearTimeout(gracefulTimer);
      gracefulTimer = undefined;
    }
  };

  const clearInterruptWarning = (): void => {
    if (interruptWaitWarning !== undefined) {
      clearTimeout(interruptWaitWarning);
      interruptWaitWarning = undefined;
    }
  };

  const emitInterruptAccepted = (): void => {
    if (interruptAcceptedEmitted || connectionSignal.aborted) return;
    interruptAcceptedEmitted = true;
    emitWsJson(ctx, {
      type: 'response.interrupt.accepted',
      response_id: turn.responseId,
      sequence_number: sequence.take(),
    }, interruptEventId, dump);
  };

  const escalateHardInterrupt = (): void => {
    if (hardAborted || turn.terminal || connectionSignal.aborted) return;
    clearGracefulTimer();
    hardAborted = true;
    emitInterruptAccepted();
    turnControl.abort();
    const interruptRequestedAt = Date.now();
    interruptWaitWarning = setTimeout(() => {
      console.warn('Floway: Responses WebSocket interrupt is still waiting for the upstream stream to stop after abort', {
        responseId: turn.responseId,
        model: requestedModelId,
        waitedMs: Date.now() - interruptRequestedAt,
      });
    }, INTERRUPT_UPSTREAM_ABORT_WARNING_MS);
  };

  turn.requestInterrupt = (reqEventId): void => {
    if (turn.interrupted || turn.terminal || !turn.created) return;
    turn.interrupted = true;
    interruptEventId = reqEventId;

    const claimed = gracefulInterrupt.trigger({
      onAccepted: () => {
        if (hardAborted || turn.terminal || connectionSignal.aborted) return;
        clearGracefulTimer();
        emitInterruptAccepted();
        gracefulTimer = setTimeout(() => {
          escalateHardInterrupt();
        }, INTERRUPT_GRACEFUL_DRAIN_TIMEOUT_MS);
      },
      onRejected: () => {
        escalateHardInterrupt();
      },
    });

    if (!claimed) {
      escalateHardInterrupt();
      return;
    }

    if (!hardAborted && !interruptAcceptedEmitted && !connectionSignal.aborted) {
      gracefulTimer = setTimeout(() => {
        escalateHardInterrupt();
      }, INTERRUPT_GRACEFUL_ACK_TIMEOUT_MS);
    }
  };

  const run = async (): Promise<void> => {
    let pendingNext: Promise<IteratorResult<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>> | null = null;
    try {
      while (true) {
        if (connectionSignal.aborted) {
          stoppedByDownstream = true;
          return;
        }

        pendingNext ??= reader.next();
        let raced;
        try {
          raced = await keepAlive.wait(pendingNext);
        } catch (nextError) {
          pendingNext = null;
          if (turn.interrupted) break;
          throw nextError;
        }

        if (raced.kind === 'aborted') {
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

        if (hardAborted) break;
        if (terminalEvent !== undefined) continue;

        const sessionEvent = isOpenAIResponsesSessionLifecycleEvent(item.value.type)
          ? (await applyOpenAIResponsesSessionEvent(item.value, {
              committer,
              responseId: turn.responseId,
            })).event
          : item.value;
        const event = completeOpenAIResponsesEventResource(sessionEvent, resourceSources);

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
          const outputIndex = readSafeJsonInteger(event.output_index);
          if (outputIndex !== undefined) pendingItems.set(outputIndex, event.item.id);
        }
        if (event.type === 'response.output_item.done') {
          const outputIndex = requireNonNegativeSafeJsonInteger(event.output_index, 'OpenAI Responses output_index');
          pendingItems.delete(outputIndex);
          completedItems.set(outputIndex, event.item);
        }
        if (event.type === 'response.output_item.interrupted') {
          const outputIndex = readSafeJsonInteger(event.output_index);
          if (outputIndex !== undefined) pendingItems.delete(outputIndex);
        }

        if (isOpenAIResponsesTerminalEvent(event)) {
          clearGracefulTimer();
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
    } finally {
      if (pendingNext !== null) void pendingNext.catch(() => {});
    }

    clearGracefulTimer();
    clearInterruptWarning();

    if (turn.interrupted && !turn.terminal) {
      emitInterruptAccepted();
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
          ...resourceSources,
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
      if (turn.interrupted) {
        emitInterruptAccepted();
      }
      if (!emitWsJson(ctx, sequence.renumber(terminalEvent), eventId, dump)) {
        stoppedByDownstream = true;
        return;
      }
    }
    turn.terminal = true;
  };

  let turnEndedFailed = true;
  let retainedClientDisconnect = false;
  try {
    await run();
  } catch (error) {
    if (connectionSignal.aborted) {
      stoppedByDownstream = true;
    } else {
      streamFailed = true;
      failTurn(500, serverErrorEnvelope(error));
      dump?.failed(error);
    }
  } finally {
    keepAlive.dispose();
    clearGracefulTimer();
    clearInterruptWarning();
    turn.requestInterrupt = undefined;

    retainedClientDisconnect = stoppedByDownstream
      && !sawSourceFailure
      && turnControl.retained;
    turnEndedFailed = streamFailed || sawSourceFailure || stoppedByDownstream || !completedNormally;
    if (turnEndedFailed) {
      evictPreviousSnapshot();
      if (!streamFailed && !retainedClientDisconnect) {
        dump?.failed(`responses ws turn failed (stopped=${stoppedByDownstream}, source-failed=${sawSourceFailure})`);
      }
    }
  }
  return turnEndedFailed ? (retainedClientDisconnect ? 499 : 500) : 200;
};
