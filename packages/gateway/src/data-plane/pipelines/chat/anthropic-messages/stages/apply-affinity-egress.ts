import type { GatewayServices } from '../../../common/index.ts';
import {
  affinityIdentity,
  serializeAnthropicMessagesStream,
  shouldSerializeStreamItems,
  type AffinityEgressOptions,
} from '../../common/index.ts';
import {
  carryResources,
  defineStep,
  getHeader,
  ok,
  optional,
  required,
  service,
  transformStream,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
  UpstreamStreamError,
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

export const wrapAnthropicMessagesAffinityEgress = <S>(
  scope: StageScope<S>,
  source: Stream<AnthropicMessagesStreamEventEx, UpstreamStreamError>,
  options: AffinityEgressOptions,
): Stream<AnthropicMessagesStreamEventEx, UpstreamStreamError> =>
  transformStream(scope, source, reader => (async function* (): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>> {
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

    const flushOpenSignatures = async function* (): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>> {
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
          const first = !firstBlockSeen;
          firstBlockSeen = true;
          const initialSignature = event.content_block.type === 'thinking' && typeof event.content_block.signature === 'string'
            ? event.content_block.signature
            : undefined;
          openBlocks.set(event.index, { type: event.content_block.type, initialSignature });

          if (first && initialSignature === undefined && event.content_block.type !== 'redacted_thinking') {
            for (const synthetic of await syntheticEvents()) yield ok(synthetic);
            indexOffset = 1;
          }

          const index = event.index + indexOffset;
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
          const block = openBlocks.get(event.index);
          if (block?.type === 'thinking') {
            block.signatureEvent = event;
          } else {
            yield ok({
              ...event,
              index: event.index + indexOffset,
              delta: {
                ...event.delta,
                signature: await options.codec.wrap(event.delta.signature, options.affinity, 'anthropic-messages.thinking.signature'),
              },
            });
          }
          continue;
        }

        if (event.type === 'content_block_stop') {
          const block = openBlocks.get(event.index);
          if (block !== undefined) {
            const signature = await wrappedSignatureEvent(event.index, block);
            if (signature !== null) yield ok(signature);
            openBlocks.delete(event.index);
          }
          yield ok({ ...event, index: event.index + indexOffset });
          continue;
        }

        if (event.type === 'content_block_delta') {
          yield ok({ ...event, index: event.index + indexOffset });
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
  })());

// Mounted directly below failover on the client-facing Anthropic Messages path
// so both native and translated turns apply client stream serialization before
// affinity sidecar stamping.
export const applyAnthropicMessagesAffinityEgressStage = defineStep({
  name: 'gateway:anthropic-messages:apply-affinity-egress',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const userAgent = getHeader(req['inbound.http.headers'], 'user-agent') ?? null;
    const serializeEnabled = shouldSerializeStreamItems(
      req.model.enabledFlags,
      'anthropicMessages',
      userAgent,
    );
    const serialized = serializeAnthropicMessagesStream(scope, res.response.value, serializeEnabled);
    const wrapped = wrapAnthropicMessagesAffinityEgress(scope, serialized, {
      codec: scope.services.affinityCodec,
      affinity: affinityIdentity(req.upstream, req.model, req.aliasRules),
    });
    return {
      ...res,
      response: carryResources(ok(wrapped), wrapped),
    };
  },
});
