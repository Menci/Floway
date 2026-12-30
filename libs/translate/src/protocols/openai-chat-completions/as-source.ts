import type { SourceProtocol } from '../../composition/index.ts';
import { openaiChatCompletionsErrorFromIR } from './as-source/error.ts';
import { writeOpenAIChatCompletionsEvents } from './as-source/events.ts';
import { readOpenAIChatCompletionsRequest } from './as-source/input-to.ts';
import { collectOpenAIChatCompletionsReplayContents, findOpenAIChatCompletionsSidecarOccurrences, verifyOpenAIChatCompletionsTurnDigest } from './as-source/round-trip.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type { OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';

/** Chat sidecars authenticate one native assistant message. */
export const openaiChatCompletionsSourceProtocol: SourceProtocol<
  'openaiChatCompletions', OpenAIChatCompletionsPayloadEx<TextValue>, OpenAIChatCompletionsStreamEventEx
> = {
  name: 'openaiChatCompletions',
  read: readOpenAIChatCompletionsRequest,
  sidecarRecognition: {
    inspect: findOpenAIChatCompletionsSidecarOccurrences,
    verify: verifyOpenAIChatCompletionsTurnDigest,
    collectCandidates: collectOpenAIChatCompletionsReplayContents,
  },
  writeError: error => ({ body: { error: openaiChatCompletionsErrorFromIR(error) } }),
  writeEvents: (payload, records, roundTrip, options) => writeOpenAIChatCompletionsEvents(records, {
    continuousUsageStats: payload.stream_options?.include_usage === true && payload.stream_options?.continuous_usage_stats === true,
    reasoningTextField: options.openaiChatCompletionsReasoningTextField,
    roundTripSidecar: options.openaiChatCompletionsRoundTripSidecar,
    roundTrip,
  }),
};
