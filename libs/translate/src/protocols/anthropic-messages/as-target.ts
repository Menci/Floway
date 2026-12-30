import type { TargetProtocol } from '../../composition/index.ts';
import type { RestoredAssistantTurn } from '../../composition/reading.ts';
import { assignCallIds, type PendingCall } from '../../composition/request/call-ids.ts';
import { allocateToolNames, type ToolNameContext } from '../../composition/request/tool-names.ts';
import type { IRInputRequestHeader, IRInputTurn } from '../../ir/input/types.ts';
import type { InputAssistantTurnFor } from '../../round-trip/input-assistant-turn.ts';
import { envelopeRootToolSchemas } from '../../shared/tool-schema-envelope.ts';
import type { TranslateOptions } from '../../types.ts';
import { readAnthropicMessagesErrorBody } from './as-target/error.ts';
import { readAnthropicMessagesEvents } from './as-target/events.ts';
import { anthropicMessagesPayloadFromSegments } from './as-target/segmented-request.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { AnthropicMessagesMessage, AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';

// Restored tool calls supply IDs for matching later results.
const callsOf = ({ turn }: RestoredAssistantTurn<Extract<AnthropicMessagesMessage<TextValue>, { role: 'assistant' }>>): readonly PendingCall[] =>
  Array.isArray(turn.content)
    ? turn.content.flatMap(block => block.type === 'tool_use' || block.type === 'server_tool_use' ? [{ callId: block.id, name: block.name }] : [])
    : [];

export const anthropicMessagesTargetProtocol: TargetProtocol<
  'anthropicMessages', AnthropicMessagesPayload<TextValue>, AnthropicMessagesStreamEventEx, AnthropicMessagesTargetContext
> = {
  name: 'anthropicMessages',
  unspillLazy: { nonCanonicalDataUrls: 'all' },
  write: (request: IRInputRequestHeader, turns: readonly (IRInputTurn | RestoredAssistantTurn<InputAssistantTurnFor<'anthropicMessages', TextValue>>)[], options: TranslateOptions) => {
    // This wire addresses a callable by one bare name, so every grouped
    // declaration and call is stated under the flat spelling it computes.
    const assigned = assignCallIds(turns, callsOf);
    const flattened = allocateToolNames(request, assigned);
    const enveloped = options.anthropicMessagesTopLevelUnionToolSchema === 'native'
      ? { request: flattened.request, turns: flattened.turns, names: new Set<string>() }
      : envelopeRootToolSchemas(flattened.request, flattened.turns);
    return {
      payload: anthropicMessagesPayloadFromSegments(enveloped.request, enveloped.turns, {
        fallbackMaxOutputTokens: options.fallbackMaxOutputTokens,
        budgetToEffortThresholds: options.budgetToEffortThresholds,
        anthropicMessagesThinkingModeTranslation: options.anthropicMessagesThinkingModeTranslation,
        anthropicMessagesTopLevelUnionToolSchema: options.anthropicMessagesTopLevelUnionToolSchema,
      }),
      // Both facts come from the same flattening that produced the request, so
      // the reader sees exactly the names the upstream was asked with.
      context: { ...flattened.context, envelopedFunctionToolNames: enveloped.names },
    };
  },
  readEvents: (frames, context, roundTripReader) => readAnthropicMessagesEvents(frames, { ...context, roundTrip: roundTripReader }),
  readError: readAnthropicMessagesErrorBody,
};

interface AnthropicMessagesTargetContext extends ToolNameContext {
  readonly envelopedFunctionToolNames: ReadonlySet<string>;
}
