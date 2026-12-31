import type { TargetProtocol } from '../../composition/index.ts';
import type { RestoredAssistantTurn } from '../../composition/reading.ts';
import type { PendingCall } from '../../composition/request/call-ids.ts';
import { forEachConversationSegment } from '../../composition/request/segments.ts';
import { prepareFlatToolTarget, type FlatToolTargetContext } from '../../composition/request/tool-names.ts';
import type { IRInputRequestHeader, IRInputTurn } from '../../ir/input/types.ts';
import type { InputAssistantTurnFor } from '../../round-trip/input-assistant-turn.ts';
import type { TranslateOptions } from '../../types.ts';
import { applyLastMessageCacheBreakpoint, applyLastSystemCacheBreakpoint, applyLastToolCacheBreakpoint } from './as-target/cache-breakpoints.ts';
import { readAnthropicMessagesErrorBody } from './as-target/error.ts';
import { readAnthropicMessagesEvents } from './as-target/events.ts';
import { anthropicMessagesConversationFromIR, anthropicMessagesHeaderFromIR } from './as-target/input-from.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { AnthropicMessagesMessage, AnthropicMessagesPayload, AnthropicMessagesStreamEventEx, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';

// Restored tool calls supply IDs for matching later results.
const callsOf = ({ turn }: RestoredAssistantTurn<Extract<AnthropicMessagesMessage<TextValue>, { role: 'assistant' }>>): readonly PendingCall[] =>
  Array.isArray(turn.content)
    ? turn.content.flatMap(block => block.type === 'tool_use' || block.type === 'server_tool_use' ? [{ callId: block.id, name: block.name }] : [])
    : [];

export const anthropicMessagesTargetProtocol: TargetProtocol<
  'anthropicMessages', AnthropicMessagesPayload<TextValue>, AnthropicMessagesStreamEventEx, FlatToolTargetContext
> = {
  name: 'anthropicMessages',
  unspillLazy: { nonCanonicalDataUrls: 'all' },
  write: (request: IRInputRequestHeader, turns: readonly (IRInputTurn | RestoredAssistantTurn<InputAssistantTurnFor<'anthropicMessages', TextValue>>)[], options: TranslateOptions) => {
    // This wire addresses a callable by one bare name, so every grouped
    // declaration and call is stated under the flat spelling it computes.
    const prepared = prepareFlatToolTarget(request, turns, callsOf);
    const system: AnthropicMessagesTextBlockParam<TextValue>[] = [];
    const messages: AnthropicMessagesMessage<TextValue>[] = [];
    const restored = new Set<AnthropicMessagesMessage<TextValue>>();
    forEachConversationSegment(prepared.turns, {
      onRestored: turn => {
        messages.push(turn);
        restored.add(turn);
      },
      onIR: (irTurns, leading) => {
        // Only the first segment may project its instruction or leading
        // system/developer messages into the top-level `system` slot.
        const segment = anthropicMessagesConversationFromIR(irTurns, leading);
        system.push(...segment.system);
        messages.push(...segment.messages);
      },
    });
    const payload: AnthropicMessagesPayload<TextValue> = {
      ...anthropicMessagesHeaderFromIR(prepared.request, options.fallbackMaxOutputTokens),
      messages,
      ...(system.length === 0 ? {} : { system }),
    };
    applyLastSystemCacheBreakpoint(system);
    applyLastToolCacheBreakpoint(payload.tools);
    applyLastMessageCacheBreakpoint(messages.filter(message => !restored.has(message)));
    return { payload, context: prepared.context };
  },
  readEvents: (frames, context, roundTripReader) => readAnthropicMessagesEvents(frames, { ...context, roundTrip: roundTripReader }),
  readError: readAnthropicMessagesErrorBody,
};
