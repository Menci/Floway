import type { SourceProtocol } from '../../composition/index.ts';
import { anthropicMessagesErrorEnvelope } from './as-source/error.ts';
import { writeAnthropicMessagesEvents } from './as-source/events.ts';
import { readAnthropicMessagesRequest } from './as-source/input-to.ts';
import { collectAnthropicMessagesReplayContents, findAnthropicMessagesSidecarOccurrences, verifyAnthropicMessagesTurnDigest } from './as-source/round-trip.ts';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';

/** Messages sidecars ride in redacted_thinking blocks and authenticate the native run of assistant messages. */
export const anthropicMessagesSourceProtocol: SourceProtocol<
  'anthropicMessages', AnthropicMessagesPayload<TextValue>, AnthropicMessagesStreamEventEx
> = {
  name: 'anthropicMessages',
  read: readAnthropicMessagesRequest,
  sidecarRecognition: {
    inspect: findAnthropicMessagesSidecarOccurrences,
    verify: verifyAnthropicMessagesTurnDigest,
    collectCandidates: collectAnthropicMessagesReplayContents,
  },
  writeError: anthropicMessagesErrorEnvelope,
  writeEvents: (_payload, records, roundTrip) => writeAnthropicMessagesEvents(records, { roundTrip }),
};
