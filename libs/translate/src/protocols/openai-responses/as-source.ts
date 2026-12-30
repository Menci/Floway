import type { SourceProtocol } from '../../composition/index.ts';
import { openaiResponsesErrorEventOf } from './as-source/error.ts';
import { writeOpenAIResponsesEvents } from './as-source/events.ts';
import { readOpenAIResponsesRequest } from './as-source/input-to.ts';
import { createRandomOpenAIResponsesResponseId } from './as-source/response-id.ts';
import { collectOpenAIResponsesReplayContents, findOpenAIResponsesSidecarOccurrences, verifyOpenAIResponsesTurnDigest } from './as-source/round-trip.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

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
    const echoedTools = tools?.filter(
      tool => tool.type === 'function' || tool.type === 'custom' || tool.type === 'namespace',
    );
    return writeOpenAIResponsesEvents(records, {
      id: responseId,
      roundTrip,
      ...(echoedTools == null || echoedTools.length === 0 ? {} : { echoedTools }),
      ...(toolChoice == null ? {} : { echoedToolChoice: toolChoice }),
    });
  },
};
