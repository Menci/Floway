import { isEqual } from 'es-toolkit';
import { klona } from 'klona/json';

import type { AnthropicCountTokensAttemptTarget } from './facts.ts';
import type { CandidateEntry } from '../../../common/facts.ts';
import type { AffinityCodec, AffinityTarget, DecodedAffinityBlob } from '../../../common/lib/affinity.ts';
import type {
  AnthropicMessagesAssistantInputContentBlock,
  AnthropicMessagesCountTokensPayload,
} from '@floway-dev/protocols/anthropic-messages';
import {
  materializeOpaqueBlobCompatibilityIdentity,
  type OpaqueBlobCompatibilityIdentity,
} from '@floway-dev/protocols/common';

interface BlobLocation {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly decoded: DecodedAffinityBlob;
}

type OptionalBlobProjection =
  | { readonly kind: 'preserve'; readonly value: string; readonly preferred: boolean }
  | { readonly kind: 'remove'; readonly incompatible: boolean; readonly degrades: boolean; readonly preferred: boolean };

const sameCompatibilityIdentity = (
  left: OpaqueBlobCompatibilityIdentity,
  right: OpaqueBlobCompatibilityIdentity,
): boolean => left.upstreamId === right.upstreamId && left.key === right.key;

const compatibilityIdentityFor = (candidate: CandidateEntry): OpaqueBlobCompatibilityIdentity =>
  materializeOpaqueBlobCompatibilityIdentity(
    candidate.model.opaqueBlobCompatibilityScope,
    candidate.upstream.id,
    candidate.model.upstreamModelId,
  );

const matchesExactTarget = (candidate: CandidateEntry, affinity: AffinityTarget): boolean =>
  candidate.upstream.id === affinity.upstreamId
  && candidate.model.id === affinity.modelId
  && isEqual(candidate.rules ?? {}, affinity.rules ?? {});

const projectOptionalBlob = (
  decoded: DecodedAffinityBlob,
  candidate: CandidateEntry,
): OptionalBlobProjection => {
  if (decoded.kind === 'foreign') return { kind: 'preserve', value: decoded.value, preferred: true };
  const compatible = sameCompatibilityIdentity(
    compatibilityIdentityFor(candidate),
    decoded.opaqueBlobCompatibilityIdentity,
  );
  const preferred = compatible && matchesExactTarget(candidate, decoded.affinity);
  if (!compatible || decoded.value === undefined) {
    return {
      kind: 'remove',
      incompatible: !compatible,
      degrades: decoded.value !== undefined,
      preferred: decoded.value === undefined || preferred,
    };
  }
  return { kind: 'preserve', value: decoded.value, preferred };
};

const isIncompatibleProjection = (projection: OptionalBlobProjection): boolean =>
  projection.kind === 'remove' && projection.incompatible;

const incompatibleThinkingBlocks = (
  blocks: readonly AnthropicMessagesAssistantInputContentBlock[],
  projections: ReadonlyMap<number, OptionalBlobProjection>,
): ReadonlySet<number> => {
  const dropped = new Set<number>();
  if (![...projections.values()].some(isIncompatibleProjection)) return dropped;
  for (const [index, block] of blocks.entries()) {
    if (block.type !== 'thinking') continue;
    const projection = projections.get(index);
    if (projection === undefined || isIncompatibleProjection(projection)) dropped.add(index);
  }
  return dropped;
};

export const buildAnthropicCountTokensAffinityTargets = async (
  payload: AnthropicMessagesCountTokensPayload,
  candidates: readonly CandidateEntry[],
  codec: Pick<AffinityCodec, 'unwrap'>,
): Promise<readonly AnthropicCountTokensAttemptTarget[]> => {
  const locations: BlobLocation[] = [];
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

  const locationsByMessage = Map.groupBy(locations, location => location.messageIndex);
  const preferred: AnthropicCountTokensAttemptTarget[] = [];
  const compatible: AnthropicCountTokensAttemptTarget[] = [];
  const degrading: AnthropicCountTokensAttemptTarget[] = [];

  for (const candidate of candidates) {
    const messagePlans = [...locationsByMessage].map(([messageIndex, messageLocations]) => {
      const content = payload.messages[messageIndex]?.content;
      if (!Array.isArray(content)) throw new Error('Anthropic Messages affinity expected content blocks');
      const projections = new Map(
        messageLocations.map(({ blockIndex, decoded }) => [blockIndex, projectOptionalBlob(decoded, candidate)]),
      );
      // Thinking blocks can only be replayed with their original upstream signature.
      // https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking#preserving-thinking-blocks
      const dropped = incompatibleThinkingBlocks(content, projections);
      return { messageIndex, projections, dropped };
    });

    const allProjections = messagePlans.flatMap(plan => [...plan.projections.values()]);
    const isDegrading = messagePlans.some(plan => plan.dropped.size > 0)
      || allProjections.some(projection => projection.kind === 'remove' && projection.degrades);
    const isPreferred = allProjections.every(projection => projection.preferred);

    const candidatePayload = klona(payload);
    if (messagePlans.length > 0) {
      const emptied = new Set<number>();
      for (const { messageIndex, projections, dropped } of messagePlans) {
        const message = candidatePayload.messages[messageIndex];
        if (message?.role !== 'assistant' || !Array.isArray(message.content)) {
          throw new Error('Anthropic Messages affinity target message changed shape');
        }
        message.content = message.content.flatMap<AnthropicMessagesAssistantInputContentBlock>((block, blockIndex) => {
          if (dropped.has(blockIndex)) return [];
          const projection = projections.get(blockIndex);
          if (projection === undefined) return [block];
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
        if (message.content.length === 0) emptied.add(messageIndex);
      }
      candidatePayload.messages = candidatePayload.messages.filter((_, index) => !emptied.has(index));
    }

    const target: AnthropicCountTokensAttemptTarget = {
      ...candidate,
      payload: candidatePayload,
    };
    if (isDegrading) degrading.push(target);
    else if (isPreferred) preferred.push(target);
    else compatible.push(target);
  }

  return [...preferred, ...compatible, ...degrading];
};
