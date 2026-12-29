import type { SourceProtocol } from '../../composition/index.ts';
import { anthropicMessagesErrorEnvelope } from './as-source/error.ts';
import { writeAnthropicMessagesEvents } from './as-source/events.ts';
import { readAnthropicMessagesRequest } from './as-source/input-to.ts';
import { collectAnthropicMessagesReplayContents, findAnthropicMessagesSidecarOccurrences, verifyAnthropicMessagesTurnDigest } from './as-source/round-trip.ts';
import {
  containsLazyText,
  unspillAllLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import type {
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';

const unspillSearchResultBlocksInMessage = async (
  message: AnthropicMessagesMessage<TextValue>,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<AnthropicMessagesMessage<TextValue>> => {
  if (!Array.isArray(message.content)) return message;
  let changed = false;
  const nextContent = await Promise.all(message.content.map(async block => {
    if (block.type === 'search_result' && containsLazyText(block)) {
      changed = true;
      return await unspillAllLazyText(block, fileStore, blobCache);
    }
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      let innerChanged = false;
      const nextInner = await Promise.all(block.content.map(async inner => {
        if (inner.type === 'search_result' && containsLazyText(inner)) {
          innerChanged = true;
          return await unspillAllLazyText(inner, fileStore, blobCache);
        }
        return inner;
      }));
      if (innerChanged) {
        changed = true;
        return { ...block, content: nextInner };
      }
    }
    return block;
  }));
  return changed ? { ...message, content: nextContent } as AnthropicMessagesMessage<TextValue> : message;
};

// Cross-protocol translation serializes Anthropic `search_result` blocks via
// `JSON.stringify`, so only `search_result` blocks containing spilled
// `LazyText` are unspilled beforehand while all other `LazyText` blocks stay lazy.
const prepareAnthropicMessagesPayload = async (
  payload: AnthropicMessagesPayload<TextValue>,
  fileStore: LazyTextBlobStore | undefined,
): Promise<AnthropicMessagesPayload<TextValue>> => {
  if (!Array.isArray(payload.messages)) return payload;
  const hasSpilledSearchResult = payload.messages.some(message => (
    Array.isArray(message.content) && message.content.some(block => (
      (block.type === 'search_result' && containsLazyText(block))
      || (block.type === 'tool_result' && Array.isArray(block.content)
        && block.content.some(inner => inner.type === 'search_result' && containsLazyText(inner)))
    ))
  ));
  if (!hasSpilledSearchResult) return payload;
  const blobCache = new Map<string, Promise<string>>();
  const messages = await Promise.all(
    payload.messages.map(message => unspillSearchResultBlocksInMessage(message, fileStore, blobCache)),
  );
  return { ...payload, messages };
};

/** Messages sidecars ride in redacted_thinking blocks and authenticate the native run of assistant messages. */
export const anthropicMessagesSourceProtocol: SourceProtocol<
  'anthropicMessages', AnthropicMessagesPayload<TextValue>, AnthropicMessagesStreamEventEx
> = {
  name: 'anthropicMessages',
  preparePayload: prepareAnthropicMessagesPayload,
  read: readAnthropicMessagesRequest,
  sidecarRecognition: {
    inspect: findAnthropicMessagesSidecarOccurrences,
    verify: verifyAnthropicMessagesTurnDigest,
    collectCandidates: collectAnthropicMessagesReplayContents,
  },
  writeError: anthropicMessagesErrorEnvelope,
  writeEvents: (_payload, records, roundTrip) => writeAnthropicMessagesEvents(records, { roundTrip }),
};
