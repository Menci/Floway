import type { GatewayServices } from '../../../common/index.ts';
import {
  affinityCodecFor,
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../common/index.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import { readSafeJsonInteger } from '@floway-dev/json-shared';
import {
  createStream,
  defineStep,
  ok,
  required,
  service,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import {
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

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

const wrapAnthropicMessagesAffinityEgress = <S>(
  scope: StageScope<S>,
  source: Stream<AnthropicMessagesStreamEventEx, OperationStreamError>,
  options: AffinityEgressOptions,
): Stream<AnthropicMessagesStreamEventEx, OperationStreamError> =>
  createStream(scope, producer => (async function* (): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, OperationStreamError>> {
    const reader = producer.open(source);
    // Anthropic Messages exposes real block boundaries. A first block that cannot carry a
    // signature is shifted behind one redacted prefix; thinking stays visible
    // while its latest signature waits for content_block_stop. Without a signature
    // delta, preserve the initial value; non-string values use the redacted prefix.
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
            data: await options.codec.wrap(undefined, options.affinity, 'anthropic-messages.redacted_thinking.data'),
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
            signature: await options.codec.wrap(block.initialSignature, options.affinity, 'anthropic-messages.thinking.signature'),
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
          signature: await options.codec.wrap(signature, options.affinity, 'anthropic-messages.thinking.signature'),
        },
      };
    };

    const flushOpenSignatures = async function* (): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, OperationStreamError>> {
      for (const [index, block] of openBlocks) {
        const signature = await wrappedSignatureEvent(index, block);
        if (signature !== null) yield ok(signature);
      }
      openBlocks.clear();
    };

    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }

        const event = item.value;
        if (event.type === 'content_block_start') {
          const eventIndex = readSafeJsonInteger(event.index);
          if (eventIndex === undefined || eventIndex < 0) {
            throw new RangeError(`Invalid Anthropic content_block_start index: ${String(event.index)}`);
          }
          const first = !firstBlockSeen;
          firstBlockSeen = true;
          const initialSignature = event.content_block.type === 'thinking' && typeof event.content_block.signature === 'string'
            ? event.content_block.signature
            : undefined;
          openBlocks.set(eventIndex, { type: event.content_block.type, initialSignature });

          if (first && initialSignature === undefined && event.content_block.type !== 'redacted_thinking') {
            for (const synthetic of await syntheticEvents()) yield ok(synthetic);
            indexOffset = 1;
          }

          const index = eventIndex + indexOffset;
          if (event.content_block.type !== 'redacted_thinking') {
            yield ok({ ...event, index });
            continue;
          }

          yield ok({
            ...event,
            index,
            content_block: {
              ...event.content_block,
              data: await options.codec.wrap(event.content_block.data, options.affinity, 'anthropic-messages.redacted_thinking.data'),
            },
          });
          continue;
        }

        if (isSignatureDeltaEvent(event)) {
          const eventIndex = readSafeJsonInteger(event.index);
          if (eventIndex === undefined || eventIndex < 0) {
            throw new RangeError(`Invalid Anthropic signature_delta index: ${String(event.index)}`);
          }
          const block = openBlocks.get(eventIndex);
          if (block?.type === 'thinking') {
            block.signatureEvent = event;
          } else {
            yield ok({
              ...event,
              index: eventIndex + indexOffset,
              delta: {
                ...event.delta,
                signature: await options.codec.wrap(event.delta.signature, options.affinity, 'anthropic-messages.thinking.signature'),
              },
            });
          }
          continue;
        }

        if (event.type === 'content_block_stop') {
          const eventIndex = readSafeJsonInteger(event.index);
          if (eventIndex === undefined || eventIndex < 0) {
            throw new RangeError(`Invalid Anthropic content_block_stop index: ${String(event.index)}`);
          }
          const block = openBlocks.get(eventIndex);
          if (block !== undefined) {
            const signature = await wrappedSignatureEvent(eventIndex, block);
            if (signature !== null) yield ok(signature);
            openBlocks.delete(eventIndex);
          }
          yield indexOffset === 0 ? item : ok({ ...event, index: eventIndex + indexOffset });
          continue;
        }

        if (event.type === 'content_block_delta') {
          const eventIndex = readSafeJsonInteger(event.index);
          if (eventIndex === undefined || eventIndex < 0) {
            throw new RangeError(`Invalid Anthropic content_block_delta index: ${String(event.index)}`);
          }
          yield indexOffset === 0 ? item : ok({ ...event, index: eventIndex + indexOffset });
          continue;
        }

        if (event.type === 'message_delta' && event.delta.stop_reason != null) {
          yield* flushOpenSignatures();
          if (!firstBlockSeen) {
            for (const synthetic of await syntheticEvents()) yield ok(synthetic);
          }
          yield item;
          continue;
        }

        if (event.type === 'message_stop') {
          yield* flushOpenSignatures();
          if (!firstBlockSeen) {
            for (const synthetic of await syntheticEvents()) yield ok(synthetic);
          }
          yield item;
          continue;
        }

        yield item;
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [source] });

export const stampAnthropicMessagesAffinityEgressStage = defineStep({
  name: 'gateway:anthropic-messages:stamp-affinity-egress',
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const wrapped = wrapAnthropicMessagesAffinityEgress(scope, body, {
      codec: affinityCodecFor(scope.services.auth),
      affinity: affinityIdentity(req.upstream, req.model, req.candidate.rules),
    });
    return {
      ...res,
      response: operationOk(head, wrapped),
    };
  },
});
