import {
  ACCEPT_ALL_AFFINITY_ANALYSIS,
  defineAffinityAnalysis,
  incompatibleReasoningParts,
  projectOpaqueBlobForTarget,
  projectOptionalAffinityBlob,
  toOpaqueBlobAffinity,
  type AffinityCodec,
  type AffinityUnwrapResult,
  type DecodedAffinityBlob,
  type OpaqueBlobIngressAction,
} from '../../common/index.ts';
import type {
  AnthropicMessagesAssistantInputContentBlock,
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import {
  OPAQUE_BLOB_AFFINITY,
  type OpaqueBlobCompatibilityIdentity,
} from '@floway-dev/protocols/common';

interface AnthropicMessagesBlobLocation {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

const stripAnthropicBlockAffinity = (
  block: AnthropicMessagesAssistantInputContentBlock,
): AnthropicMessagesAssistantInputContentBlock => {
  if (!(OPAQUE_BLOB_AFFINITY in block)) return block;
  const { [OPAQUE_BLOB_AFFINITY]: _affinity, ...clean } = block;
  return clean as AnthropicMessagesAssistantInputContentBlock;
};

export const unwrapAnthropicMessagesAffinity = async (
  payload: AnthropicMessagesPayload,
  codec: AffinityCodec,
): Promise<AffinityUnwrapResult<AnthropicMessagesPayload>> => {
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

  const annotatedMessages: AnthropicMessagesMessage[] = payload.messages.map((message, messageIndex) => {
    const ownedBlocks = ownedByMessage.get(messageIndex);
    if (ownedBlocks === undefined || message.role !== 'assistant' || !Array.isArray(message.content)) {
      return message;
    }
    const nextContent = message.content.map((block, blockIndex): AnthropicMessagesAssistantInputContentBlock => {
      const decoded = ownedBlocks.get(blockIndex);
      if (decoded === undefined) return block;
      if (block.type === 'thinking') {
        return {
          ...block,
          [OPAQUE_BLOB_AFFINITY]: { signature: toOpaqueBlobAffinity(decoded) },
        };
      }
      if (block.type === 'redacted_thinking') {
        return {
          ...block,
          [OPAQUE_BLOB_AFFINITY]: { data: toOpaqueBlobAffinity(decoded) },
        };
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

export const projectAnthropicMessagesAffinityIngress = (
  payload: AnthropicMessagesPayload,
  target: OpaqueBlobCompatibilityIdentity,
): AnthropicMessagesPayload => {
  const hasAnnotated = payload.messages.some(message =>
    message.role === 'assistant'
    && Array.isArray(message.content)
    && message.content.some(block => OPAQUE_BLOB_AFFINITY in block));
  if (!hasAnnotated) return payload;

  const nextMessages: AnthropicMessagesMessage[] = [];
  for (const message of payload.messages) {
    if (
      message.role !== 'assistant'
      || !Array.isArray(message.content)
      || !message.content.some(block => OPAQUE_BLOB_AFFINITY in block)
    ) {
      nextMessages.push(message);
      continue;
    }

    const assistantMessage = message as AnthropicMessagesAssistantMessage;
    const content = assistantMessage.content as AnthropicMessagesAssistantInputContentBlock[];
    const projections = new Map<number, OpaqueBlobIngressAction>();
    for (const [blockIndex, block] of content.entries()) {
      if (block.type === 'thinking') {
        const affinity = block[OPAQUE_BLOB_AFFINITY]?.signature;
        if (affinity !== undefined) {
          projections.set(blockIndex, projectOpaqueBlobForTarget(affinity, target));
        } else if (typeof block.signature === 'string' && block.signature !== '') {
          projections.set(blockIndex, { kind: 'preserve', value: block.signature });
        }
      } else if (block.type === 'redacted_thinking') {
        const affinity = block[OPAQUE_BLOB_AFFINITY]?.data;
        if (affinity !== undefined) {
          projections.set(blockIndex, projectOpaqueBlobForTarget(affinity, target));
        }
      }
    }

    const dropped = incompatibleReasoningParts(content, projections, block => block.type === 'thinking');
    const nextContent = content.flatMap<AnthropicMessagesAssistantInputContentBlock>((block, blockIndex) => {
      if (dropped.has(blockIndex)) return [];
      const clean = stripAnthropicBlockAffinity(block);
      if (block.type === 'redacted_thinking' && block[OPAQUE_BLOB_AFFINITY]?.data !== undefined) {
        const action = projections.get(blockIndex)!;
        return action.kind === 'preserve'
          ? [{ ...clean, data: action.value } as AnthropicMessagesAssistantInputContentBlock]
          : [];
      }
      if (block.type === 'thinking' && block[OPAQUE_BLOB_AFFINITY]?.signature !== undefined) {
        const action = projections.get(blockIndex)!;
        if (action.kind === 'preserve') {
          return [{ ...clean, signature: action.value } as AnthropicMessagesAssistantInputContentBlock];
        }
        const { signature: _signature, ...unsigned } = clean as Extract<AnthropicMessagesAssistantInputContentBlock, { type: 'thinking' }>;
        return [unsigned as AnthropicMessagesAssistantInputContentBlock];
      }
      return [clean];
    });

    if (nextContent.length > 0) {
      nextMessages.push({ ...assistantMessage, content: nextContent });
    }
  }

  return {
    ...payload,
    messages: nextMessages,
  };
};
