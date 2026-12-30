import {
  ACCEPT_ALL_AFFINITY_ANALYSIS,
  defineAffinityAnalysis,
  hasOpaqueBlobAffinity,
  isIncompatibleAffinityProjection,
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
import { isTextValue, isTextValueNonEmpty, type TextValue } from '@floway-dev/json-shared';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsEncryptedReasoningDetail,
  OpenAIChatCompletionsMessageEx,
  OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/upstream-shared';

export const isEncryptedReasoningDetail = (value: unknown): value is OpenAIChatCompletionsEncryptedReasoningDetail => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return 'type' in value && value.type === 'reasoning.encrypted' && 'data' in value && typeof value.data === 'string';
};

export interface OpenAIChatCompletionsRedactedThinkingBlock extends Record<string, unknown> {
  type: 'redacted_thinking';
  data: string;
}

export const isRedactedThinkingBlock = (value: unknown): value is OpenAIChatCompletionsRedactedThinkingBlock => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return 'type' in value && value.type === 'redacted_thinking' && 'data' in value && typeof value.data === 'string';
};

const REASONING_FIELDS = [
  'reasoning_text',
  'reasoning_content',
  'reasoning',
  'reasoning_details',
  'reasoning_items',
  'thinking_blocks',
] as const;

const hasAssistantAffinityAnnotation = (message: OpenAIChatCompletionsMessageEx<TextValue>): boolean => {
  if (message.role !== 'assistant') return false;
  if (hasOpaqueBlobAffinity(message)) return true;
  if (Array.isArray(message.reasoning_details) && message.reasoning_details.some(detail =>
    isEncryptedReasoningDetail(detail) && hasOpaqueBlobAffinity(detail))) {
    return true;
  }
  if (Array.isArray(message.thinking_blocks) && message.thinking_blocks.some(block =>
    isRedactedThinkingBlock(block) && hasOpaqueBlobAffinity(block))) {
    return true;
  }
  return false;
};

export const unwrapOpenAIChatCompletionsAffinity = async <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  codec: AffinityCodec,
): Promise<AffinityUnwrapResult<OpenAIChatCompletionsPayloadEx<TText>>> => {
  const locations: Array<{
    readonly index: number;
    readonly opaque: DecodedAffinityBlob | undefined;
    readonly details: Map<number, DecodedAffinityBlob>;
    readonly thinkingBlocks: Map<number, DecodedAffinityBlob>;
  }> = [];
  let hasOwned = false;

  for (const [index, message] of payload.messages.entries()) {
    if (message.role !== 'assistant') continue;
    const opaque = typeof message.reasoning_opaque === 'string'
      ? await codec.unwrap(message.reasoning_opaque, 'openai-chat-completions.reasoning_opaque')
      : undefined;
    if (opaque?.kind === 'owned') hasOwned = true;
    const details = new Map<number, DecodedAffinityBlob>();
    if (Array.isArray(message.reasoning_details)) {
      for (const [detailIndex, detail] of message.reasoning_details.entries()) {
        if (!isEncryptedReasoningDetail(detail)) continue;
        const decoded = await codec.unwrap(
          detail.data,
          'openai-chat-completions.reasoning_details.reasoning.encrypted.data',
        );
        if (decoded.kind === 'owned') hasOwned = true;
        details.set(detailIndex, decoded);
      }
    }
    const thinkingBlocks = new Map<number, DecodedAffinityBlob>();
    if (Array.isArray(message.thinking_blocks)) {
      for (const [blockIndex, block] of message.thinking_blocks.entries()) {
        if (!isRedactedThinkingBlock(block)) continue;
        const decoded = await codec.unwrap(
          block.data,
          'openai-chat-completions.thinking_blocks.redacted_thinking.data',
        );
        if (decoded.kind === 'owned') hasOwned = true;
        thinkingBlocks.set(blockIndex, decoded);
      }
    }
    if (opaque !== undefined || details.size > 0 || thinkingBlocks.size > 0) {
      locations.push({ index, opaque, details, thinkingBlocks });
    }
  }

  if (!hasOwned) {
    return {
      payload,
      analysis: ACCEPT_ALL_AFFINITY_ANALYSIS,
    };
  }

  const locationsByMessage = new Map(locations.map(location => [location.index, location]));
  const annotatedMessages = payload.messages.map((message, index): OpenAIChatCompletionsMessageEx<TText> => {
    const location = locationsByMessage.get(index);
    if (location === undefined || message.role !== 'assistant') return message;
    const ownedOpaque = location.opaque?.kind === 'owned' ? location.opaque : undefined;
    const hasOwnedDetails = [...location.details.values()].some(blob => blob.kind === 'owned');
    const hasOwnedThinkingBlocks = [...location.thinkingBlocks.values()].some(blob => blob.kind === 'owned');
    if (ownedOpaque === undefined && !hasOwnedDetails && !hasOwnedThinkingBlocks) return message;

    const next: OpenAIChatCompletionsAssistantMessageEx<TText> = ownedOpaque !== undefined
      ? withOpaqueBlobAffinity(message, { reasoning_opaque: toOpaqueBlobAffinity(ownedOpaque) })
      : { ...message };
    if (hasOwnedDetails && Array.isArray(message.reasoning_details)) {
      next.reasoning_details = message.reasoning_details.map((detail, detailIndex) => {
        const decoded = location.details.get(detailIndex);
        if (decoded?.kind !== 'owned' || !isEncryptedReasoningDetail(detail)) {
          return detail;
        }
        return withOpaqueBlobAffinity(detail, { data: toOpaqueBlobAffinity(decoded) });
      });
    }
    if (hasOwnedThinkingBlocks && Array.isArray(message.thinking_blocks)) {
      next.thinking_blocks = message.thinking_blocks.map((block, blockIndex) => {
        const decoded = location.thinkingBlocks.get(blockIndex);
        if (decoded?.kind !== 'owned' || !isRedactedThinkingBlock(block)) {
          return block;
        }
        return withOpaqueBlobAffinity(block, { data: toOpaqueBlobAffinity(decoded) });
      });
    }
    return next;
  });

  const analysis = defineAffinityAnalysis([], candidate => {
    const messages = locations.map(({ index, opaque, details, thinkingBlocks }) => {
      const opaqueProjection = opaque === undefined ? undefined : projectOptionalAffinityBlob(opaque, candidate);
      const detailProjections = new Map(
        [...details].map(([detailIndex, blob]) => [detailIndex, projectOptionalAffinityBlob(blob, candidate)]),
      );
      const thinkingBlockProjections = new Map(
        [...thinkingBlocks].map(([blockIndex, blob]) => [blockIndex, projectOptionalAffinityBlob(blob, candidate)]),
      );
      const projections = [...detailProjections.values(), ...thinkingBlockProjections.values()];
      if (opaqueProjection !== undefined) projections.push(opaqueProjection);
      const dropsReasoning = projections.some(isIncompatibleAffinityProjection);
      const message = payload.messages[index];
      const hasReasoning = message?.role === 'assistant' && REASONING_FIELDS.some(field => {
        const value = message[field];
        return isTextValue(value)
          ? isTextValueNonEmpty(value)
          : value != null && (!Array.isArray(value) || value.length > 0);
      });
      return {
        degrades: (dropsReasoning && hasReasoning)
          || projections.some(projection => projection.kind === 'remove' && projection.degrades),
        preferred: projections.every(projection => projection.preferred),
      };
    });

    return {
      kind: 'accepted',
      degrades: messages.some(message => message.degrades),
      preferred: messages.every(message => message.preferred),
    };
  });

  return {
    payload: { ...payload, messages: annotatedMessages },
    analysis,
  };
};

export const projectOpenAIChatCompletionsAffinityIngress = <TText extends TextValue = string>(
  payload: OpenAIChatCompletionsPayloadEx<TText>,
  target: OpaqueBlobCompatibilityIdentity,
): OpenAIChatCompletionsPayloadEx<TText> => {
  if (!payload.messages.some(hasAssistantAffinityAnnotation)) return payload;

  const nextMessages = payload.messages.map((message): OpenAIChatCompletionsMessageEx<TText> => {
    if (message.role !== 'assistant' || !hasAssistantAffinityAnnotation(message)) return message;
    const opaqueAffinity = readOpaqueBlobAffinitySlots(message)?.reasoning_opaque;
    const opaqueAction = opaqueAffinity === undefined
      ? undefined
      : projectOpaqueBlobForTarget(opaqueAffinity, target);

    const detailActions = new Map<number, OpaqueBlobIngressAction>();
    if (Array.isArray(message.reasoning_details)) {
      for (const [detailIndex, detail] of message.reasoning_details.entries()) {
        if (!isEncryptedReasoningDetail(detail)) continue;
        const detailAffinity = readOpaqueBlobAffinitySlots(detail)?.data;
        if (detailAffinity !== undefined) {
          detailActions.set(detailIndex, projectOpaqueBlobForTarget(detailAffinity, target));
        }
      }
    }

    const thinkingBlockActions = new Map<number, OpaqueBlobIngressAction>();
    if (Array.isArray(message.thinking_blocks)) {
      for (const [blockIndex, block] of message.thinking_blocks.entries()) {
        if (!isRedactedThinkingBlock(block)) continue;
        const blockAffinity = readOpaqueBlobAffinitySlots(block)?.data;
        if (blockAffinity !== undefined) {
          thinkingBlockActions.set(blockIndex, projectOpaqueBlobForTarget(blockAffinity, target));
        }
      }
    }

    const actions: OpaqueBlobIngressAction[] = [...detailActions.values(), ...thinkingBlockActions.values()];
    if (opaqueAction !== undefined) actions.push(opaqueAction);
    const cleanAssistant = stripOpaqueBlobAffinity(message);

    if (actions.some(isIncompatibleAffinityProjection)) {
      const cleaned: OpenAIChatCompletionsAssistantMessageEx<TText> = { ...cleanAssistant };
      delete cleaned.reasoning_opaque;
      for (const field of REASONING_FIELDS) delete cleaned[field];
      return cleaned;
    }

    const next: OpenAIChatCompletionsAssistantMessageEx<TText> = { ...cleanAssistant };
    if (opaqueAction?.kind === 'preserve') {
      next.reasoning_opaque = opaqueAction.value;
    } else if (opaqueAction?.kind === 'remove') {
      delete next.reasoning_opaque;
    }

    if (detailActions.size > 0 && Array.isArray(message.reasoning_details)) {
      const reasoningDetails = message.reasoning_details.flatMap((detail, detailIndex) => {
        const action = detailActions.get(detailIndex);
        if (action === undefined) return [detail];
        if (!isEncryptedReasoningDetail(detail)) {
          throw new Error(`Recorded encrypted reasoning detail is missing at index ${detailIndex}`);
        }
        const cleanDetail = stripOpaqueBlobAffinity(detail);
        if (action.kind === 'remove') return [];
        return [{ ...cleanDetail, data: action.value }];
      });
      if (reasoningDetails.length === 0) {
        delete next.reasoning_details;
      } else {
        next.reasoning_details = reasoningDetails;
      }
    }

    if (thinkingBlockActions.size > 0 && Array.isArray(message.thinking_blocks)) {
      const thinkingBlocks = message.thinking_blocks.flatMap((block, blockIndex) => {
        const action = thinkingBlockActions.get(blockIndex);
        if (action === undefined) return [block];
        if (!isRedactedThinkingBlock(block)) {
          throw new Error(`Recorded redacted thinking block is missing at index ${blockIndex}`);
        }
        const cleanBlock = stripOpaqueBlobAffinity(block);
        if (action.kind === 'remove') return [];
        return [{ ...cleanBlock, data: action.value }];
      });
      if (thinkingBlocks.length === 0) {
        delete next.thinking_blocks;
      } else {
        next.thinking_blocks = thinkingBlocks;
      }
    }

    return next;
  });

  return { ...payload, messages: nextMessages };
};
