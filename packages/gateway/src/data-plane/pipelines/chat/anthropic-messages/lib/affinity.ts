import {
  defineAffinityRequest,
  incompatibleReasoningParts,
  projectOptionalAffinityBlob,
  type AffinityCodec,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
} from '../../common/index.ts';
import type {
  AnthropicMessagesAssistantContentBlock,
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesMessage,
} from '@floway-dev/protocols/anthropic-messages';
import type { AnthropicMessagesUpstreamPayload } from '@floway-dev/upstream';

interface AnthropicMessagesBlobLocation {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

export const analyzeAnthropicMessagesAffinity = async (
  upstreamPayload: AnthropicMessagesUpstreamPayload,
  codec: AffinityCodec,
): Promise<AffinityRequestAnalysis<AnthropicMessagesUpstreamPayload>> => {
  const payload = upstreamPayload.body;
  const locations: AnthropicMessagesBlobLocation[] = [];
  for (const [messageIndex, message] of payload.messages.entries()) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const [blockIndex, block] of message.content.entries()) {
      if (block.type === 'thinking' && typeof block.signature === 'string' && block.signature !== '') {
        locations.push({
          messageIndex,
          blockIndex,
          decoded: await codec.unwrap(block.signature, 'anthropic-messages.thinking.signature'),
        });
      } else if (block.type === 'redacted_thinking') {
        locations.push({
          messageIndex,
          blockIndex,
          decoded: await codec.unwrap(block.data, 'anthropic-messages.redacted_thinking.data'),
        });
      }
    }
  }

  if (locations.length === 0) {
    return defineAffinityRequest([], () => ({
      kind: 'accepted',
      degrades: false,
      preferred: true,
      materialize: () => upstreamPayload,
    }));
  }

  const locationsByMessage = Map.groupBy(locations, location => location.messageIndex);
  return defineAffinityRequest([], candidate => {
    const messages = [...locationsByMessage].map(([messageIndex, messageLocations]) => {
      const { content } = payload.messages[messageIndex]!;
      if (!Array.isArray(content)) throw new Error('Anthropic Messages affinity expected content blocks');
      const projections = new Map(
        messageLocations.map(({ blockIndex, decoded }) => [blockIndex, projectOptionalAffinityBlob(decoded, candidate)]),
      );
      // Thinking can only be replayed with its original upstream signature.
      // https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking#preserving-thinking-blocks
      const dropped = incompatibleReasoningParts(content, projections, block => block.type === 'thinking');
      return { messageIndex, projections, dropped };
    });
    const messagePlan = new Map(messages.map(entry => [entry.messageIndex, entry]));
    const projections = messages.flatMap(message => [...message.projections.values()]);

    return {
      kind: 'accepted',
      degrades: messages.some(message => message.dropped.size > 0)
        || projections.some(projection => projection.kind === 'remove' && projection.degrades),
      preferred: projections.every(projection => projection.preferred),
      materialize: () => {
        const nextMessages: AnthropicMessagesMessage[] = [];
        for (const [messageIndex, message] of payload.messages.entries()) {
          const plan = messagePlan.get(messageIndex);
          if (plan === undefined) {
            nextMessages.push(message);
            continue;
          }
          const assistantMessage = message as AnthropicMessagesAssistantMessage;
          if (!Array.isArray(assistantMessage.content)) {
            nextMessages.push(message);
            continue;
          }
          const nextContent = assistantMessage.content.flatMap<AnthropicMessagesAssistantContentBlock>((block, blockIndex) => {
            if (plan.dropped.has(blockIndex)) return [];
            const projection = plan.projections.get(blockIndex);
            if (projection === undefined) return [block as AnthropicMessagesAssistantContentBlock];
            if (block.type === 'redacted_thinking') {
              return projection.kind === 'preserve'
                ? [{ ...block, data: projection.value } as AnthropicMessagesAssistantContentBlock]
                : [];
            }
            if (block.type !== 'thinking') {
              throw new Error('Anthropic Messages affinity location no longer points at thinking');
            }
            if (projection.kind === 'preserve') {
              return [{ ...block, signature: projection.value } as AnthropicMessagesAssistantContentBlock];
            }
            const { signature: _signature, ...unsigned } = block;
            return [unsigned as AnthropicMessagesAssistantContentBlock];
          });
          if (nextContent.length > 0) {
            nextMessages.push({ ...assistantMessage, content: nextContent });
          }
        }
        return {
          ...upstreamPayload,
          body: {
            ...payload,
            messages: nextMessages,
          },
        };
      },
    };
  });
};
