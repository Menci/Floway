import type { SourceProtocol } from '../../composition/index.ts';
import { openaiResponsesErrorEventOf } from './as-source/error.ts';
import { writeOpenAIResponsesEvents } from './as-source/events.ts';
import { readOpenAIResponsesRequest } from './as-source/input-to.ts';
import { createRandomOpenAIResponsesResponseId } from './as-source/response-id.ts';
import { collectOpenAIResponsesReplayContents, findOpenAIResponsesSidecarOccurrences, verifyOpenAIResponsesTurnDigest } from './as-source/round-trip.ts';
import {
  containsLazyText,
  unspillAllLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';

// SSE response events echo the client's `tools` verbatim via JSON.stringify,
// so any spilled `image_generation.input_image_mask.image_url` inside `tools`
// is unspilled before translation while `input` stays lazy.
const prepareOpenAIResponsesPayload = async (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  fileStore: LazyTextBlobStore | undefined,
): Promise<CanonicalOpenAIResponsesPayload<TextValue>> => {
  if (payload.tools == null || !containsLazyText(payload.tools)) return payload;
  const tools = await unspillAllLazyText(payload.tools, fileStore);
  return { ...payload, tools };
};

/** Preserve grouped callable identity as namespace and name for source event restoration. */
export const openaiResponsesSourceProtocol: SourceProtocol<
  'openaiResponses', CanonicalOpenAIResponsesPayload<TextValue>, OpenAIResponsesStreamEventEx
> = {
  name: 'openaiResponses',
  preparePayload: prepareOpenAIResponsesPayload,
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
    if (tools != null && containsLazyText(tools)) {
      throw new TypeError('OpenAI Responses echoed tools contain spilled LazyText; unspill before writing events');
    }
    return writeOpenAIResponsesEvents(records, {
      id: responseId,
      roundTrip,
      ...(tools == null || tools.length === 0 ? {} : { echoedTools: tools as OpenAIResponsesTool[] }),
      ...(toolChoice == null ? {} : { echoedToolChoice: toolChoice }),
    });
  },
};
