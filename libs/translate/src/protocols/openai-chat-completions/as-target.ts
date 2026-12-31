import type { TargetProtocol } from '../../composition/index.ts';
import type { RestoredAssistantTurn } from '../../composition/reading.ts';
import type { IRInputToolResultItemWithCallId, PendingCall } from '../../composition/request/call-ids.ts';
import { forEachConversationSegment } from '../../composition/request/segments.ts';
import { prepareFlatToolTarget, type FlatToolTargetContext } from '../../composition/request/tool-names.ts';
import type { InputAssistantTurnFor } from '../../round-trip/input-assistant-turn.ts';
import { readOpenAIChatCompletionsErrorBody } from './as-target/error.ts';
import { readOpenAIChatCompletionsEvents } from './as-target/events.ts';
import { openaiChatCompletionsConversationFromIR, openaiChatCompletionsHeaderFromIR } from './as-target/input-from.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { OpenAIChatCompletionsMessageEx, OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';

type ChatRestoredAssistantTurn = InputAssistantTurnFor<'openaiChatCompletions', TextValue>;

interface ChatRestoredCall extends PendingCall {
  readonly legacy?: true;
}

// Chat messages store `function_call` and `tool_calls` on separate fields
// without stream order; subtracting modern wire IDs as a multiset recovers the
// single legacy call's authenticated source ID regardless of order.
const legacySourceCallId = (piece: RestoredAssistantTurn<ChatRestoredAssistantTurn>): string | undefined => {
  const remainingModernIds = new Map<string, number>();
  for (const call of piece.turn.tool_calls ?? []) {
    remainingModernIds.set(call.id, (remainingModernIds.get(call.id) ?? 0) + 1);
  }
  const remaining: (string | undefined)[] = [];
  for (const id of piece.sourceCallIds) {
    if (id !== undefined) {
      const count = remainingModernIds.get(id) ?? 0;
      if (count > 0) {
        if (count === 1) remainingModernIds.delete(id);
        else remainingModernIds.set(id, count - 1);
        continue;
      }
    }
    remaining.push(id);
  }
  if (remainingModernIds.size > 0 || remaining.length !== 1) {
    throw new Error('Authenticated round-trip call IDs do not match restored Chat Completions tool calls');
  }
  return remaining[0];
};

const callsOf = (piece: RestoredAssistantTurn<ChatRestoredAssistantTurn>): readonly ChatRestoredCall[] => {
  const legacyCall = piece.turn.function_call;
  const legacyCallId = legacyCall == null ? undefined : legacySourceCallId(piece);
  return [
    ...(legacyCall == null ? [] : [{
      name: legacyCall.name,
      ...(legacyCallId === undefined ? {} : { callId: legacyCallId }),
      legacy: true as const,
    }]),
    ...(piece.turn.tool_calls ?? []).map(call => ({ callId: call.id, name: call.type === 'function' ? call.function.name : call.custom.name })),
  ];
};

export const openaiChatCompletionsTargetProtocol: TargetProtocol<
  'openaiChatCompletions', OpenAIChatCompletionsPayloadEx<TextValue>, OpenAIChatCompletionsStreamEventEx, Pick<FlatToolTargetContext, 'originalToolNames' | 'envelopedFunctionToolNames'>
> = {
  name: 'openaiChatCompletions',
  unspillLazy: { nonCanonicalDataUrls: 'audio' },
  // This wire addresses a callable by one bare name, so every grouped
  // declaration and call is stated under the flat spelling it computes.
  write: (request, turns, options) => {
    const legacyResults = new Map<IRInputToolResultItemWithCallId, string>();
    const prepared = prepareFlatToolTarget(request, turns, callsOf, {
      onMatch: (result, match) => {
        if (match.restored?.legacy) legacyResults.set(result, match.name);
      },
    });
    const messages: OpenAIChatCompletionsMessageEx<TextValue>[] = [];
    forEachConversationSegment(prepared.turns, {
      onRestored: turn => { messages.push(turn); },
      onIR: irTurns => {
        messages.push(...openaiChatCompletionsConversationFromIR(irTurns, legacyResults, options.openaiChatCompletionsToolResultMedia));
      },
    });
    return {
      payload: { ...openaiChatCompletionsHeaderFromIR(prepared.request, options.budgetToEffortThresholds), messages },
      context: {
        originalToolNames: prepared.context.originalToolNames,
        envelopedFunctionToolNames: prepared.context.envelopedFunctionToolNames,
      },
    };
  },
  readEvents: (frames, context, roundTripReader) =>
    readOpenAIChatCompletionsEvents(frames, { ...context, roundTrip: roundTripReader }),
  readError: readOpenAIChatCompletionsErrorBody,
};
