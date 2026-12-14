import {
  ACCEPT_ALL_AFFINITY_ANALYSIS,
  defineAffinityAnalysis,
  hasOpaqueBlobAffinity,
  incompatibleReasoningParts,
  projectOpaqueBlobForTarget,
  projectOptionalAffinityBlob,
  readOpaqueBlobAffinitySlots,
  stripOpaqueBlobAffinity,
  toOpaqueBlobAffinity,
  withOpaqueBlobAffinity,
  type AffinityCodec,
  type AffinityUnwrapResult,
  type DecodedAffinityBlob,
  type OpaqueBlobIngressAction,
} from '../../common/index.ts';
import type {
  AnthropicMessagesAssistantInputContentBlock,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/upstream-shared';

interface AnthropicMessagesBlobLocation {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

export const unwrapAnthropicMessagesAffinity = async <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
  codec: AffinityCodec,
): Promise<AffinityUnwrapResult<AnthropicMessagesPayload<TText>>> => {
  const locations: AnthropicMessagesBlobLocation[] = [];
  let hasOwned = false;

  for (const [messageIndex, message] of payload.messages.entries()) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type === 'thinking' && typeof block.signature === 'string' && block.signature !== '') {
        const decoded = await codec.unwrap(block.signature, 'anthropic-messages.thinking.signature');
        if (decoded.kind === 'owned') hasOwned = true;
        locations.push({ messageIndex, blockIndex, decoded });
      } else if (block.type === 'redacted_thinking') {
        const decoded = await codec.unwrap(block.data, 'anthropic-messages.redacted_thinking.data');
        if (decoded.kind === 'owned') hasOwned = true;
        locations.push({ messageIndex, blockIndex, decoded });
      }
    }
  }

  if (!hasOwned) {
    return {
      payload,
      analysis: ACCEPT_ALL_AFFINITY_ANALYSIS,
    };
  }

  const locationsByMessage = Map.groupBy(locations, location => location.messageIndex);
  const ownedByMessage = new Map<number, Map<number, Extract<DecodedAffinityBlob, { readonly kind: 'owned' }>>>();
  for (const location of locations) {
    if (location.decoded.kind !== 'owned') continue;
    let map = ownedByMessage.get(location.messageIndex);
    if (map === undefined) {
      map = new Map();
      ownedByMessage.set(location.messageIndex, map);
    }
    map.set(location.blockIndex, location.decoded);
  }

  const annotatedMessages: AnthropicMessagesMessage<TText>[] = payload.messages.map((message, messageIndex) => {
    const ownedBlocks = ownedByMessage.get(messageIndex);
    if (ownedBlocks === undefined || message.role !== 'assistant' || !Array.isArray(message.content)) {
      return message;
    }
    const nextContent = message.content.map((block, blockIndex): AnthropicMessagesAssistantInputContentBlock<TText> => {
      const decoded = ownedBlocks.get(blockIndex);
      if (decoded === undefined) return block;
      if (block.type === 'thinking') {
        return withOpaqueBlobAffinity(block, { signature: toOpaqueBlobAffinity(decoded) });
      }
      if (block.type === 'redacted_thinking') {
        return withOpaqueBlobAffinity(block, { data: toOpaqueBlobAffinity(decoded) });
      }
      return block;
    });
    return { ...message, content: nextContent };
  });

  const analysis = defineAffinityAnalysis([], candidate => {
    const messages = [...locationsByMessage].map(([messageIndex, messageLocations]) => {
      const { content } = payload.messages[messageIndex]!;
      if (!Array.isArray(content)) throw new Error('Anthropic Messages affinity expected content blocks');
      const projections = new Map(
        messageLocations.map(({ blockIndex, decoded }) => [blockIndex, projectOptionalAffinityBlob(decoded, candidate)]),
      );
      // Thinking can only be replayed with its original upstream signature.
      // https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking#preserving-thinking-blocks
      const dropped = incompatibleReasoningParts(content, projections, block => block.type === 'thinking');
      return { projections, dropped };
    });
    const projections = messages.flatMap(message => [...message.projections.values()]);

    return {
      kind: 'accepted',
      degrades: messages.some(message => message.dropped.size > 0)
        || projections.some(projection => projection.kind === 'remove' && projection.degrades),
      preferred: projections.every(projection => projection.preferred),
    };
  });

  return {
    payload: { ...payload, messages: annotatedMessages },
    analysis,
  };
};

export const projectAnthropicMessagesAffinityIngress = <TText extends TextValue = string>(
  payload: AnthropicMessagesPayload<TText>,
  target: OpaqueBlobCompatibilityIdentity,
): AnthropicMessagesPayload<TText> => {
  const hasAnnotated = payload.messages.some(message =>
    message.role === 'assistant'
    && Array.isArray(message.content)
    && message.content.some(hasOpaqueBlobAffinity));
  if (!hasAnnotated) return payload;

  const nextMessages: AnthropicMessagesMessage<TText>[] = [];
  for (const message of payload.messages) {
    if (
      message.role !== 'assistant'
      || !Array.isArray(message.content)
      || !message.content.some(hasOpaqueBlobAffinity)
    ) {
      nextMessages.push(message);
      continue;
    }

    const content = message.content;
    const projections = new Map<number, OpaqueBlobIngressAction>();
    for (const [blockIndex, block] of content.entries()) {
      if (block.type === 'thinking') {
        const affinity = readOpaqueBlobAffinitySlots<'signature'>(block)?.signature;
        if (affinity !== undefined) {
          projections.set(blockIndex, projectOpaqueBlobForTarget(affinity, target));
        } else if (typeof block.signature === 'string' && block.signature !== '') {
          projections.set(blockIndex, { kind: 'preserve', value: block.signature });
        }
      } else if (block.type === 'redacted_thinking') {
        const affinity = readOpaqueBlobAffinitySlots<'data'>(block)?.data;
        if (affinity !== undefined) {
          projections.set(blockIndex, projectOpaqueBlobForTarget(affinity, target));
        }
      }
    }

    const dropped = incompatibleReasoningParts(content, projections, block => block.type === 'thinking');
    const nextContent = content.flatMap<AnthropicMessagesAssistantInputContentBlock<TText>>((block, blockIndex) => {
      if (dropped.has(blockIndex)) return [];
      const clean = stripOpaqueBlobAffinity(block);
      if (block.type === 'redacted_thinking' && readOpaqueBlobAffinitySlots<'data'>(block)?.data !== undefined) {
        const action = projections.get(blockIndex)!;
        return action.kind === 'preserve'
          ? [{ ...clean, data: action.value } as AnthropicMessagesAssistantInputContentBlock<TText>]
          : [];
      }
      if (block.type === 'thinking' && readOpaqueBlobAffinitySlots<'signature'>(block)?.signature !== undefined) {
        const action = projections.get(blockIndex)!;
        if (action.kind === 'preserve') {
          return [{ ...clean, signature: action.value } as AnthropicMessagesAssistantInputContentBlock<TText>];
        }
        const { signature: _signature, ...unsigned } = clean as Extract<AnthropicMessagesAssistantInputContentBlock<TText>, { type: 'thinking' }>;
        return [unsigned as AnthropicMessagesAssistantInputContentBlock<TText>];
      }
      return [clean];
    });

    if (nextContent.length > 0) {
      nextMessages.push({ ...message, content: nextContent });
    }
  }

  return {
    ...payload,
    messages: nextMessages,
  };
};
