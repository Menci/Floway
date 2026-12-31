import type { TargetProtocol } from '../../composition/index.ts';
import type { RestoredAssistantTurn } from '../../composition/reading.ts';
import { assignCallIds, type PendingCall } from '../../composition/request/call-ids.ts';
import { forEachConversationSegment } from '../../composition/request/segments.ts';
import { readOpenAIResponsesErrorBody } from './as-target/error.ts';
import { readOpenAIResponsesEvents } from './as-target/events.ts';
import { openaiResponsesConversationFromIR, openaiResponsesHeaderFromIR } from './as-target/input-from.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { CanonicalOpenAIResponsesPayload, CanonicalOpenAIResponsesInputItem, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

type ResponsesRestoredAssistantTurn = readonly CanonicalOpenAIResponsesInputItem<TextValue>[];

// Responses call and result IDs accept at most 64 characters.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json
const RESPONSES_MAX_CALL_ID_LENGTH = 64;

const callsOf = ({ turn }: RestoredAssistantTurn<ResponsesRestoredAssistantTurn>): readonly PendingCall[] =>
  turn.flatMap(item => item.type === 'function_call' || item.type === 'custom_tool_call'
    ? [{ callId: item.call_id, name: item.name }]
    : []);

/** Restored Responses turns expose their own call IDs, and returned call items carry the IDs needed for event correlation. */
export const openaiResponsesTargetProtocol: TargetProtocol<
  'openaiResponses', CanonicalOpenAIResponsesPayload<TextValue>, OpenAIResponsesStreamEventEx
> = {
  name: 'openaiResponses',
  write: (request, turns, options) => {
    const assigned = assignCallIds(turns, callsOf, { maxGeneratedCallIdLength: RESPONSES_MAX_CALL_ID_LENGTH });
    const input: CanonicalOpenAIResponsesInputItem<TextValue>[] = [];
    let instructions: TextValue | undefined;
    forEachConversationSegment(assigned, {
      onRestored: turn => { input.push(...turn); },
      onIR: (irTurns, leading) => {
        const segment = openaiResponsesConversationFromIR(irTurns, leading);
        if (segment.instructions != null) instructions = segment.instructions;
        input.push(...segment.input);
      },
    });
    return {
      payload: {
        ...openaiResponsesHeaderFromIR(request, options.budgetToEffortThresholds),
        input,
        ...(instructions === undefined ? {} : { instructions }),
      },
      context: undefined,
    };
  },
  readEvents: (frames, _context, roundTripReader) => readOpenAIResponsesEvents(frames, { roundTrip: roundTripReader }),
  readError: readOpenAIResponsesErrorBody,
};
