import type {
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from './index.ts';
import { isOpenAIResponsesErrorEvent, isOpenAIResponsesTerminalEvent } from './terminal-event.ts';
import { readSafeJsonInteger } from '@floway-dev/json-shared';

export const OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE = 'OpenAI Responses stream ended without a terminal event.';

export type OpenAIResponsesErrorStreamEvent = Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>;
export type OpenAIResponsesTerminalStreamEvent = Extract<
  OpenAIResponsesStreamEventEx,
  { type: 'response.completed' | 'response.incomplete' | 'response.failed' }
>;

export type OpenAIResponsesAccumulatorOutcome =
  | {
    readonly kind: 'response';
    readonly event: OpenAIResponsesTerminalStreamEvent;
    readonly response: OpenAIResponsesResultEx;
  }
  | { readonly kind: 'error'; readonly error: OpenAIResponsesErrorStreamEvent }
  | { readonly kind: 'missing-terminal' };

export interface OpenAIResponsesEventAccumulator {
  accept: (event: OpenAIResponsesStreamEventEx) => void;
  outputItem: (index: number) => OpenAIResponsesOutputItemEx | undefined;
  outputItems: () => OpenAIResponsesOutputItemEx[];
  outcome: () => OpenAIResponsesAccumulatorOutcome;
  result: () => OpenAIResponsesResultEx;
}

const errorMessage = (error: OpenAIResponsesErrorStreamEvent): string =>
  'message' in error ? error.message : error.error.message;

// Collects OpenAI Responses stream events without rewriting terminal snapshots:
// `outcome()` and `result()` preserve the first terminal `response` object
// verbatim (matching the generic contract that vendor-specific snapshot repair
// belongs in the owning upstream package), while `outputItem()` / `outputItems()`
// expose closed `response.output_item.done` snapshots by `output_index`.
export const createOpenAIResponsesEventAccumulator = (): OpenAIResponsesEventAccumulator => {
  let errorEvent: OpenAIResponsesErrorStreamEvent | undefined;
  let terminalEvent: OpenAIResponsesTerminalStreamEvent | undefined;
  const closedItems = new Map<number, OpenAIResponsesOutputItemEx>();

  const accept = (event: OpenAIResponsesStreamEventEx): void => {
    if (isOpenAIResponsesErrorEvent(event)) {
      errorEvent = event;
      return;
    }
    if (event.type === 'response.output_item.done') {
      const outputIndex = readSafeJsonInteger(event.output_index);
      if (outputIndex === undefined || outputIndex < 0) throw new RangeError(`Invalid OpenAI Responses output_index: ${String(event.output_index)}`);
      closedItems.set(outputIndex, event.item);
      return;
    }
    if (
      terminalEvent === undefined
      && (event.type === 'response.completed'
        || event.type === 'response.incomplete'
        || event.type === 'response.failed')
    ) {
      terminalEvent = event;
    }
  };

  const outputItem = (index: number): OpenAIResponsesOutputItemEx | undefined =>
    closedItems.get(index);

  const outputItems = (): OpenAIResponsesOutputItemEx[] =>
    [...closedItems.entries()]
      .toSorted(([left], [right]) => left - right)
      .map(([, item]) => item);

  const outcome = (): OpenAIResponsesAccumulatorOutcome => {
    if (terminalEvent !== undefined) {
      if (
        (terminalEvent.type === 'response.failed' || terminalEvent.response.status === 'failed')
        && errorEvent !== undefined
      ) {
        return { kind: 'error', error: errorEvent };
      }
      return { kind: 'response', event: terminalEvent, response: terminalEvent.response };
    }
    if (errorEvent !== undefined) {
      return { kind: 'error', error: errorEvent };
    }
    return { kind: 'missing-terminal' };
  };

  const result = (): OpenAIResponsesResultEx => {
    const resolved = outcome();
    if (resolved.kind === 'response') return resolved.response;
    if (resolved.kind === 'error') throw new Error(errorMessage(resolved.error), { cause: resolved.error });
    throw new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
  };

  return { accept, outputItem, outputItems, outcome, result };
};

export async function reassembleOpenAIResponsesEvents(events: AsyncIterable<OpenAIResponsesStreamEventEx>): Promise<OpenAIResponsesResultEx> {
  const accumulator = createOpenAIResponsesEventAccumulator();
  for await (const event of events) {
    accumulator.accept(event);
    if (isOpenAIResponsesTerminalEvent(event)) break;
  }
  return accumulator.result();
}
