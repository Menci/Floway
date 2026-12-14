import type { SourceProtocol } from '../../composition/index.ts';
import { openaiResponsesErrorEventOf } from './as-source/error.ts';
import { writeOpenAIResponsesEvents } from './as-source/events.ts';
import { readOpenAIResponsesRequest } from './as-source/input-to.ts';
import { createRandomOpenAIResponsesResponseId } from './as-source/response-id.ts';
import { collectOpenAIResponsesReplayContents, findOpenAIResponsesSidecarOccurrences, verifyOpenAIResponsesTurnDigest } from './as-source/round-trip.ts';
import type { TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

/** Preserve grouped callable identity as namespace and name for source event restoration. */
export const openaiResponsesSourceProtocol: SourceProtocol<
  'openaiResponses', CanonicalOpenAIResponsesPayload<TextValue>, OpenAIResponsesStreamEventEx
> = {
  name: 'openaiResponses',
  read: readOpenAIResponsesRequest,
  sidecarRecognition: {
    inspect: findOpenAIResponsesSidecarOccurrences,
    verify: verifyOpenAIResponsesTurnDigest,
    collectCandidates: collectOpenAIResponsesReplayContents,
  },
  writeError: error => ({ body: openaiResponsesErrorEventOf(error) }),
  writeEvents: (payload, records, roundTrip) => {
    const responseId = createRandomOpenAIResponsesResponseId();
    // The response objects echo the client's own declarations, which only the
    // payload states as the client wrote them: the IR holds a normalized form
    // and the upstream states none of this at all.
    const { tools, tool_choice: toolChoice } = payload;
    return writeOpenAIResponsesEvents(records, {
      id: responseId,
      roundTrip,
      ...(tools == null || tools.length === 0 ? {} : { echoedTools: tools }),
      ...(toolChoice == null ? {} : { echoedToolChoice: toolChoice }),
    });
  },
};
