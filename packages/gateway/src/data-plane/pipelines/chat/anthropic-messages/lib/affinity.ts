import type { AffinityCodec, DecodedAffinityBlob } from '../../../common/lib/affinity-codec.ts';
import {
  defineAffinityRequest,
  incompatibleReasoningParts,
  projectOptionalAffinityBlob,
  type AffinityEgressOptions,
  type AffinityRequestAnalysis,
} from '../../common/lib/affinity.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesAssistantContentBlock,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject, type ProtocolStreamError } from '@floway-dev/protocols/common';

interface AnthropicMessagesBlobLocation {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

export const analyzeAnthropicMessagesAffinity = async (
  payload: AnthropicMessagesPayload,
  codec: AffinityCodec,
): Promise<AffinityRequestAnalysis<AnthropicMessagesPayload>> => {
  const locations: AnthropicMessagesBlobLocation[] = [];
  for (const [messageIndex, message] of payload.messages.entries()) {
    if (!isJsonObject(message) || message.role !== 'assistant' || !Array.isArray(message.content)) continue;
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
    const byMessageIndex = new Map(messages.map(entry => [entry.messageIndex, entry]));
    const projections = messages.flatMap(message => [...message.projections.values()]);

    return {
      kind: 'accepted',
      degrades: messages.some(message => message.dropped.size > 0)
        || projections.some(projection => projection.kind === 'remove' && projection.degrades),
      preferred: projections.every(projection => projection.preferred),
      // Structural path copy preserves JSON.rawJSON number tokens without cloning them.
      materialize: () => {
        if (byMessageIndex.size === 0) return payload;
        const nextMessages: AnthropicMessagesMessage[] = [];
        for (const [messageIndex, message] of payload.messages.entries()) {
          const plan = byMessageIndex.get(messageIndex);
          if (plan === undefined) {
            nextMessages.push(message);
            continue;
          }
          if (!isJsonObject(message) || message.role !== 'assistant' || !Array.isArray(message.content)) {
            nextMessages.push(message);
            continue;
          }
          const nextContent = message.content.flatMap<AnthropicMessagesAssistantContentBlock>((block, blockIndex) => {
            if (plan.dropped.has(blockIndex)) return [];
            const projection = plan.projections.get(blockIndex);
            if (projection === undefined) return [block as AnthropicMessagesAssistantContentBlock];
            if (block.type === 'redacted_thinking') {
              return projection.kind === 'preserve' ? [{ ...block, data: projection.value }] : [];
            }
            if (block.type !== 'thinking') {
              throw new Error('Anthropic Messages affinity location no longer points at thinking');
            }
            if (projection.kind === 'preserve') return [{ ...block, signature: projection.value }];
            const { signature: _signature, ...unsigned } = block;
            return [unsigned as typeof block];
          });
          if (nextContent.length > 0) {
            nextMessages.push({ ...message, content: nextContent });
          }
        }
        return {
          ...payload,
          messages: nextMessages,
        };
      },
    };
  });
};

interface OpenBlock {
  readonly type: string;
  readonly initialSignature: string | undefined;
  signatureEvent?: SignatureDeltaEvent;
}

type ContentBlockDeltaEvent = Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_delta' }>;
type SignatureDeltaEvent = ContentBlockDeltaEvent & {
  readonly delta: Extract<ContentBlockDeltaEvent['delta'], { type: 'signature_delta' }>;
};

const isSignatureDeltaEvent = (event: AnthropicMessagesStreamEventEx): event is SignatureDeltaEvent =>
  event.type === 'content_block_delta' && event.delta.type === 'signature_delta';

export const wrapAnthropicMessagesAffinityEgress = async function* (
  items: AsyncIterable<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>>,
  options: AffinityEgressOptions,
): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>> {
  const { affinity } = options;
  const openBlocks = new Map<number, OpenBlock>();
  let syntheticPrefixEmitted = false;
  let firstBlockSeen = false;
  let indexOffset = 0;

  const syntheticEvents = async (): Promise<AnthropicMessagesStreamEventEx[]> => {
    if (syntheticPrefixEmitted) return [];
    syntheticPrefixEmitted = true;
    return [
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'redacted_thinking',
          data: await options.codec.wrap(undefined, affinity, 'anthropic-messages.redacted_thinking.data'),
        },
      },
      { type: 'content_block_stop', index: 0 },
    ];
  };

  const wrappedSignatureEvent = async (
    index: number,
    block: OpenBlock,
  ): Promise<AnthropicMessagesStreamEventEx | null> => {
    if (block.signatureEvent === undefined && block.initialSignature === undefined) return null;
    if (block.signatureEvent === undefined) {
      return {
        type: 'content_block_delta',
        index: index + indexOffset,
        delta: {
          type: 'signature_delta',
          signature: await options.codec.wrap(block.initialSignature, affinity, 'anthropic-messages.thinking.signature'),
        },
      };
    }
    const { index: _index, delta, ...eventExtras } = block.signatureEvent;
    const { signature, ...deltaExtras } = delta;
    return {
      ...eventExtras,
      type: 'content_block_delta',
      index: index + indexOffset,
      delta: {
        ...deltaExtras,
        type: 'signature_delta',
        signature: await options.codec.wrap(signature, affinity, 'anthropic-messages.thinking.signature'),
      },
    };
  };

  const flushOpenSignatures = async function* (): AsyncGenerator<
    Result<AnthropicMessagesStreamEventEx, ProtocolStreamError<HttpStreamError>>
  > {
    for (const [index, block] of openBlocks) {
      const signature = await wrappedSignatureEvent(index, block);
      if (signature !== null) yield { ok: true, value: signature };
    }
    openBlocks.clear();
  };

  for await (const item of items) {
    if (!item.ok) {
      yield item;
      return;
    }

    const event = item.value;
    if (event.type === 'content_block_start') {
      const first = !firstBlockSeen;
      firstBlockSeen = true;
      const initialSignature = event.content_block.type === 'thinking' && typeof event.content_block.signature === 'string'
        ? event.content_block.signature
        : undefined;
      openBlocks.set(event.index, { type: event.content_block.type, initialSignature });

      if (first && initialSignature === undefined && event.content_block.type !== 'redacted_thinking') {
        for (const synthetic of await syntheticEvents()) yield { ok: true, value: synthetic };
        indexOffset = 1;
      }

      const index = event.index + indexOffset;
      if (event.content_block.type !== 'redacted_thinking') {
        yield { ok: true, value: { ...event, index } };
        continue;
      }

      yield {
        ok: true,
        value: {
          ...event,
          index,
          content_block: {
            ...event.content_block,
            data: await options.codec.wrap(event.content_block.data, affinity, 'anthropic-messages.redacted_thinking.data'),
          },
        },
      };
      continue;
    }

    if (isSignatureDeltaEvent(event)) {
      const block = openBlocks.get(event.index);
      if (block?.type === 'thinking') {
        block.signatureEvent = event;
      } else {
        yield {
          ok: true,
          value: {
            ...event,
            index: event.index + indexOffset,
            delta: {
              ...event.delta,
              signature: await options.codec.wrap(event.delta.signature, affinity, 'anthropic-messages.thinking.signature'),
            },
          },
        };
      }
      continue;
    }

    if (event.type === 'content_block_stop') {
      const block = openBlocks.get(event.index);
      if (block !== undefined) {
        const signature = await wrappedSignatureEvent(event.index, block);
        if (signature !== null) yield { ok: true, value: signature };
        openBlocks.delete(event.index);
      }
      yield { ok: true, value: { ...event, index: event.index + indexOffset } };
      continue;
    }

    if (event.type === 'content_block_delta') {
      yield { ok: true, value: { ...event, index: event.index + indexOffset } };
      continue;
    }

    if (event.type === 'message_delta' && event.delta.stop_reason != null) {
      yield* flushOpenSignatures();
      if (!firstBlockSeen) {
        for (const synthetic of await syntheticEvents()) yield { ok: true, value: synthetic };
      }
      yield item;
      continue;
    }

    if (event.type === 'message_stop') {
      yield* flushOpenSignatures();
      if (!firstBlockSeen) {
        for (const synthetic of await syntheticEvents()) yield { ok: true, value: synthetic };
      }
      yield item;
      return;
    }

    yield item;
    if (event.type === 'error') return;
  }
};
