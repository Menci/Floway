import {
  buildWsErrorFrame,
  createDownstreamSequence,
  INTERRUPT_UPSTREAM_ABORT_WARNING_MS,
  KEEP_ALIVE_EVENT_TYPE,
  serializeWsJson,
  serverErrorEnvelope,
} from './protocol.ts';
import type { DumpAccumulator } from '../../../../../../dump/accumulator.ts';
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
} from '../../lib/session.ts';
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
import type { OperationStreamError } from '@floway-dev/upstream';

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
  readonly cancelTurnCall: () => void;
  readonly teardownTurnCall: () => void;
  readonly failTurn: (status: number, error: Record<string, unknown>, retryAfter?: string) => void;
  readonly evictPreviousSnapshot: () => void;
}): Promise<void> => {
  const {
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
  } = options;
  const connectionSignal = ctx.scope.signal;
  const keepAlive = createStreamKeepAliveWaiter<OpenAIResponsesStreamEventEx, OperationStreamError>(connectionSignal);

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
  let streamFailed = false;

  const clearInterruptWarning = (): void => {
    if (turn.interruptWaitWarning !== undefined) {
      clearTimeout(turn.interruptWaitWarning);
      turn.interruptWaitWarning = undefined;
    }
  };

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
    cancelTurnCall();
  };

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
    keepAlive.dispose();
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
    if (dump !== null) ctx.scope.services.persistTurnDump(dump, turnEndedFailed ? 500 : 200);
  }
};
