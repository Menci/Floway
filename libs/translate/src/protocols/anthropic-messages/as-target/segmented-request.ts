import { type RestoredAssistantTurn } from '../../../composition/reading.ts';
import type { IRInputTurnWithCallIds } from '../../../composition/request/call-ids.ts';
import { segmentTurns } from '../../../composition/request/segments.ts';
import type { IRInputRequestHeader } from '../../../ir/input/types.ts';
import type { TranslateOptions } from '../../../types.ts';
import { applyLastMessageCacheBreakpoint, applyLastSystemCacheBreakpoint, applyLastToolCacheBreakpoint } from './cache-breakpoints.ts';
import { anthropicMessagesConversationFromIR, anthropicMessagesHeaderFromIR } from './input-from.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { AnthropicMessagesMessage, AnthropicMessagesPayload, AnthropicMessagesTextBlockParam } from '@floway-dev/protocols/anthropic-messages';

/**
 * Preserve restored native Messages turns verbatim and compute request-wide fields once.
 * Apply cache breakpoints after complete assembly, leaving restored turns untouched.
 */
export const anthropicMessagesPayloadFromSegments = (
  request: IRInputRequestHeader,
  turns: readonly (IRInputTurnWithCallIds | RestoredAssistantTurn<AnthropicMessagesMessage<TextValue>>)[],
  options: Pick<
    TranslateOptions,
    'fallbackMaxOutputTokens' | 'budgetToEffortThresholds' | 'anthropicMessagesThinkingModeTranslation' | 'anthropicMessagesTopLevelUnionToolSchema'
  >,
): AnthropicMessagesPayload<TextValue> => {
  const system: AnthropicMessagesTextBlockParam<TextValue>[] = [];
  const messages: AnthropicMessagesMessage<TextValue>[] = [];
  const restored = new Set<AnthropicMessagesMessage<TextValue>>();
  for (const piece of segmentTurns(turns)) {
    if (piece.kind === 'restored') {
      messages.push(piece.turn);
      restored.add(piece.turn);
      continue;
    }
    // Only the first segment may project its instruction or leading
    // system/developer messages into the top-level `system` slot.
    const segment = anthropicMessagesConversationFromIR(piece.turns, piece.leading);
    system.push(...segment.system);
    messages.push(...segment.messages);
  }

  const target: AnthropicMessagesPayload<TextValue> = {
    ...anthropicMessagesHeaderFromIR(request, options),
    messages,
    ...(system.length === 0 ? {} : { system }),
  };
  applyLastSystemCacheBreakpoint(system);
  applyLastToolCacheBreakpoint(target.tools);
  applyLastMessageCacheBreakpoint(messages.filter(message => !restored.has(message)));
  return target;
};
