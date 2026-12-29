import type { SourceProtocol } from '../../composition/index.ts';
import { anthropicMessagesErrorEnvelope } from './as-source/error.ts';
import { writeAnthropicMessagesEvents } from './as-source/events.ts';
import { readAnthropicMessagesRequest } from './as-source/input-to.ts';
import { collectAnthropicMessagesReplayContents, findAnthropicMessagesSidecarOccurrences, verifyAnthropicMessagesTurnDigest } from './as-source/round-trip.ts';
import {
  unspillAllLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';

// `readAnthropicMessagesRequest` serializes `search_result` blocks via
// `JSON.stringify`, so spilled `LazyText` inside them must be unspilled first.
const unspillAnthropicMessagesLazyPayload = async (
  payload: AnthropicMessagesPayload<TextValue>,
  fileStore: LazyTextBlobStore | undefined,
): Promise<AnthropicMessagesPayload<TextValue>> => {
  let blobCache: Map<string, Promise<string>> | undefined;
  let messagesChanged = false;
  const messages = await Promise.all(payload.messages.map(async message => {
    if (message.role !== 'user' || !Array.isArray(message.content)) return message;
    let contentChanged = false;
    const content = await Promise.all(message.content.map(async block => {
      if (block.type !== 'tool_result' || !Array.isArray(block.content)) return block;
      let innerChanged = false;
      const inner = await Promise.all(block.content.map(async part => {
        if (part.type !== 'search_result') return part;
        blobCache ??= new Map<string, Promise<string>>();
        const unspilled = await unspillAllLazyText(part, fileStore, blobCache);
        if (unspilled !== part) innerChanged = true;
        return unspilled;
      }));
      if (!innerChanged) return block;
      contentChanged = true;
      return { ...block, content: inner };
    }));
    if (!contentChanged) return message;
    messagesChanged = true;
    return { ...message, content };
  }));
  return messagesChanged ? { ...payload, messages } : payload;
};

/** Messages sidecars ride in redacted_thinking blocks and authenticate the native run of assistant messages. */
export const anthropicMessagesSourceProtocol: SourceProtocol<
  'anthropicMessages', AnthropicMessagesPayload<TextValue>, AnthropicMessagesStreamEventEx
> = {
  name: 'anthropicMessages',
  unspillLazyPayload: unspillAnthropicMessagesLazyPayload,
  read: readAnthropicMessagesRequest,
  sidecarRecognition: {
    inspect: findAnthropicMessagesSidecarOccurrences,
    verify: verifyAnthropicMessagesTurnDigest,
    collectCandidates: collectAnthropicMessagesReplayContents,
  },
  writeError: anthropicMessagesErrorEnvelope,
  writeEvents: (_payload, records, roundTrip) => writeAnthropicMessagesEvents(records, { roundTrip }),
};
