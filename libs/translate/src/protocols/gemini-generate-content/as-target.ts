import type { TargetProtocol } from '../../composition/index.ts';
import type { RestoredAssistantTurn } from '../../composition/reading.ts';
import { assignCallIds, type IRInputToolResultItemWithCallId, type MatchedCall, type PendingCall } from '../../composition/request/call-ids.ts';
import { allocateToolNames, type ToolNameContext } from '../../composition/request/tool-names.ts';
import type { IRInputRequestHeader, IRInputTurn } from '../../ir/input/types.ts';
import { envelopeRootToolSchemas } from '../../shared/tool-schema-envelope.ts';
import type { TranslateOptions } from '../../types.ts';
import type { GeminiGenerateContentInputAssistantTurn } from './as-target/assistant-turn.ts';
import { readGeminiGenerateContentErrorBody } from './as-target/error.ts';
import { readGeminiGenerateContentEvents } from './as-target/events.ts';
import { geminiGenerateContentPayloadFromIR, type GeminiGenerateContentMatchedCall } from './as-target/input-from.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { GeminiGenerateContentPayload, GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';

interface GenerateContentTargetContext extends ToolNameContext {
  readonly fallbackModel?: string;
  readonly envelopedFunctionToolNames: ReadonlySet<string>;
}

interface RestoredGenerateContentCall extends PendingCall {
  readonly wireId?: string;
}

const restoredCallsOf = (
  piece: RestoredAssistantTurn<GeminiGenerateContentInputAssistantTurn<TextValue>>,
): readonly RestoredGenerateContentCall[] => {
  const calls = piece.turn.flatMap(entry => entry.parts.flatMap(part => (part.functionCall === undefined ? [] : [part.functionCall])));
  if (calls.length !== piece.sourceCallIds.length) {
    throw new Error('Authenticated round-trip call IDs do not match restored Gemini GenerateContent function calls');
  }
  return calls.map((call, index): RestoredGenerateContentCall => {
    const sourceCallId = piece.sourceCallIds[index];
    if (call.id !== undefined && call.id !== '') {
      if (sourceCallId !== call.id) {
        throw new Error('Authenticated round-trip call ID does not match restored Gemini GenerateContent wire call ID');
      }
      return { callId: call.id, name: call.name, wireId: call.id };
    }
    return {
      ...(sourceCallId === undefined ? {} : { callId: sourceCallId }),
      name: call.name,
    };
  });
};

export const geminiGenerateContentTargetProtocol: TargetProtocol<
  'geminiGenerateContent',
  GeminiGenerateContentPayload<TextValue>,
  GeminiGenerateContentStreamEvent,
  GenerateContentTargetContext
> = {
  name: 'geminiGenerateContent',
  unspillLazy: { nonCanonicalDataUrls: 'all', toolResultText: true },
  write: (
    request: IRInputRequestHeader,
    turns: readonly (IRInputTurn | RestoredAssistantTurn<GeminiGenerateContentInputAssistantTurn<TextValue>>)[],
    options: TranslateOptions,
  ) => {
    const restoredCallCounts = new Map<RestoredAssistantTurn<GeminiGenerateContentInputAssistantTurn<TextValue>>, number>();
    const matched = new Map<IRInputToolResultItemWithCallId, MatchedCall<RestoredGenerateContentCall>>();
    const assigned = assignCallIds(turns, piece => {
      const calls = restoredCallsOf(piece);
      restoredCallCounts.set(piece, calls.length);
      return calls;
    }, {
      onMatch: (result, match) => {
        matched.set(result, match);
      },
    });
    const flattened = allocateToolNames(request, assigned);
    const enveloped = envelopeRootToolSchemas(flattened.request, flattened.turns);
    // Call positions stay invariant across `assignCallIds`, `allocateToolNames`,
    // and `envelopeRootToolSchemas`, so indexing non-restored calls by
    // `match.order` binds every `tool_result` to its allocated wire name.
    const assistantWireNameByOrder: (string | undefined)[] = [];
    let order = 0;
    for (const piece of enveloped.turns) {
      if (piece.kind === 'restored') {
        order += restoredCallCounts.get(piece)!;
      } else if (piece.kind === 'assistant') {
        for (const item of piece.items) {
          if (item.type === 'function_call' || item.type === 'custom_tool_call') {
            assistantWireNameByOrder[order++] = item.name;
          }
        }
      }
    }
    const matchedToolResults = new Map<IRInputToolResultItemWithCallId, GeminiGenerateContentMatchedCall>();
    for (const [result, match] of matched) {
      matchedToolResults.set(result, match.restored !== undefined
        ? { name: match.restored.name, ...(match.restored.wireId === undefined ? {} : { wireId: match.restored.wireId }), order: match.order }
        : { name: assistantWireNameByOrder[match.order]!, wireId: match.callId, order: match.order });
    }
    const payload = geminiGenerateContentPayloadFromIR(
      enveloped.request,
      enveloped.turns,
      matchedToolResults,
      {
        budgetToEffortThresholds: options.budgetToEffortThresholds,
        thinkingControlStyle: options.geminiGenerateContentThinkingControlStyle,
        missingThoughtSignature: options.geminiGenerateContentMissingThoughtSignature,
      },
    );
    return {
      payload,
      context: {
        ...flattened.context,
        ...(options.fallbackModel === undefined ? {} : { fallbackModel: options.fallbackModel }),
        envelopedFunctionToolNames: enveloped.names,
      },
    };
  },
  readEvents: (frames, context, roundTripReader) =>
    readGeminiGenerateContentEvents(frames, {
      ...context,
      roundTrip: roundTripReader,
    }),
  readError: readGeminiGenerateContentErrorBody,
};
