import {
  ACCEPT_ALL_AFFINITY_ANALYSIS,
  defineAffinityAnalysis,
  isIncompatibleAffinityProjection,
  projectOpaqueBlobForTarget,
  projectOptionalAffinityBlob,
  toOpaqueBlobAffinity,
  type AffinityCodec,
  type AffinityUnwrapResult,
  type DecodedAffinityBlob,
  type OpaqueBlobIngressAction,
} from '../../common/index.ts';
import {
  OPAQUE_BLOB_AFFINITY,
  type OpaqueBlobCompatibilityIdentity,
} from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsEncryptedReasoningDetail,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';

export type EncryptedReasoningDetail = OpenAIChatCompletionsEncryptedReasoningDetail;

export const isEncryptedReasoningDetail = (value: unknown): value is EncryptedReasoningDetail => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return 'type' in value && value.type === 'reasoning.encrypted' && 'data' in value && typeof value.data === 'string';
};

const REASONING_FIELDS = [
  'reasoning_text',
  'reasoning_content',
  'reasoning',
  'reasoning_details',
  'reasoning_items',
  'thinking_blocks',
] as const;

const hasAssistantAffinityAnnotation = (message: OpenAIChatCompletionsMessage): boolean => {
  if (message.role !== 'assistant') return false;
  const assistant = message as OpenAIChatCompletionsAssistantMessageEx;
  if (OPAQUE_BLOB_AFFINITY in assistant) return true;
  if (!Array.isArray(assistant.reasoning_details)) return false;
  return assistant.reasoning_details.some(detail =>
    isEncryptedReasoningDetail(detail) && OPAQUE_BLOB_AFFINITY in detail);
};

export const unwrapOpenAIChatCompletionsAffinity = async (
  payload: OpenAIChatCompletionsPayloadEx,
  codec: AffinityCodec,
): Promise<AffinityUnwrapResult<OpenAIChatCompletionsPayloadEx>> => {
  const locations: Array<{
    readonly index: number;
    readonly opaque: DecodedAffinityBlob | undefined;
    readonly details: Map<number, DecodedAffinityBlob>;
  }> = [];
  let hasOwned = false;

  for (const [index, message] of payload.messages.entries()) {
    if (message.role !== 'assistant') continue;
    const extensions = message as OpenAIChatCompletionsAssistantMessageEx;
    const opaque = typeof extensions.reasoning_opaque === 'string'
      ? await codec.unwrap(extensions.reasoning_opaque, 'openai-chat-completions.reasoning_opaque')
      : undefined;
    if (opaque?.kind === 'owned') hasOwned = true;
    const details = new Map<number, DecodedAffinityBlob>();
    if (Array.isArray(extensions.reasoning_details)) {
      for (const [detailIndex, detail] of extensions.reasoning_details.entries()) {
        if (!isEncryptedReasoningDetail(detail)) continue;
        const decoded = await codec.unwrap(
          detail.data,
          'openai-chat-completions.reasoning_details.reasoning.encrypted.data',
        );
        if (decoded.kind === 'owned') hasOwned = true;
        details.set(detailIndex, decoded);
      }
    }
    if (opaque !== undefined || details.size > 0) locations.push({ index, opaque, details });
  }

  if (!hasOwned) {
    return {
      payload,
      analysis: ACCEPT_ALL_AFFINITY_ANALYSIS,
    };
  }

  const locationsByMessage = new Map(locations.map(location => [location.index, location]));
  const annotatedMessages = payload.messages.map((message, index): OpenAIChatCompletionsMessage => {
    const location = locationsByMessage.get(index);
    if (location === undefined || message.role !== 'assistant') return message;
    const assistant = message as OpenAIChatCompletionsAssistantMessageEx;
    const ownedOpaque = location.opaque?.kind === 'owned' ? location.opaque : undefined;
    const hasOwnedDetails = [...location.details.values()].some(blob => blob.kind === 'owned');
    if (ownedOpaque === undefined && !hasOwnedDetails) return message;

    const next: OpenAIChatCompletionsAssistantMessageEx = {
      ...assistant,
      ...(ownedOpaque !== undefined
        ? { [OPAQUE_BLOB_AFFINITY]: { reasoning_opaque: toOpaqueBlobAffinity(ownedOpaque) } }
        : {}),
    };
    if (hasOwnedDetails && Array.isArray(assistant.reasoning_details)) {
      next.reasoning_details = assistant.reasoning_details.map((detail, detailIndex) => {
        const decoded = location.details.get(detailIndex);
        if (decoded?.kind !== 'owned' || !isEncryptedReasoningDetail(detail)) {
          return detail;
        }
        return {
          ...detail,
          [OPAQUE_BLOB_AFFINITY]: { data: toOpaqueBlobAffinity(decoded) },
        };
      });
    }
    return next;
  });

  const analysis = defineAffinityAnalysis([], candidate => {
    const messages = locations.map(({ index, opaque, details }) => {
      const opaqueProjection = opaque === undefined ? undefined : projectOptionalAffinityBlob(opaque, candidate);
      const detailProjections = new Map(
        [...details].map(([detailIndex, blob]) => [detailIndex, projectOptionalAffinityBlob(blob, candidate)]),
      );
      const projections = [...detailProjections.values()];
      if (opaqueProjection !== undefined) projections.push(opaqueProjection);
      const dropsReasoning = projections.some(isIncompatibleAffinityProjection);
      const message = payload.messages[index] as OpenAIChatCompletionsAssistantMessageEx;
      const hasReasoning = REASONING_FIELDS.some(field => {
        const value = message[field];
        return value != null && value !== '' && (!Array.isArray(value) || value.length > 0);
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

export const projectOpenAIChatCompletionsAffinityIngress = (
  payload: OpenAIChatCompletionsPayloadEx,
  target: OpaqueBlobCompatibilityIdentity,
): OpenAIChatCompletionsPayloadEx => {
  if (!payload.messages.some(hasAssistantAffinityAnnotation)) return payload;

  const nextMessages = payload.messages.map((message): OpenAIChatCompletionsMessage => {
    if (!hasAssistantAffinityAnnotation(message)) return message;
    const assistant = message as OpenAIChatCompletionsAssistantMessageEx;
    const opaqueAffinity = assistant[OPAQUE_BLOB_AFFINITY]?.reasoning_opaque;
    const opaqueAction = opaqueAffinity === undefined
      ? undefined
      : projectOpaqueBlobForTarget(opaqueAffinity, target);

    const detailActions = new Map<number, OpaqueBlobIngressAction>();
    if (Array.isArray(assistant.reasoning_details)) {
      for (const [detailIndex, detail] of assistant.reasoning_details.entries()) {
        if (!isEncryptedReasoningDetail(detail)) continue;
        const detailAffinity = detail[OPAQUE_BLOB_AFFINITY]?.data;
        if (detailAffinity !== undefined) {
          detailActions.set(detailIndex, projectOpaqueBlobForTarget(detailAffinity, target));
        }
      }
    }

    const actions: OpaqueBlobIngressAction[] = [...detailActions.values()];
    if (opaqueAction !== undefined) actions.push(opaqueAction);
    const { [OPAQUE_BLOB_AFFINITY]: _affinity, ...cleanAssistant } = assistant;

    if (actions.some(isIncompatibleAffinityProjection)) {
      const cleaned: OpenAIChatCompletionsAssistantMessageEx = { ...cleanAssistant };
      delete cleaned.reasoning_opaque;
      for (const field of REASONING_FIELDS) delete cleaned[field];
      return cleaned;
    }

    const next: OpenAIChatCompletionsAssistantMessageEx = { ...cleanAssistant };
    if (opaqueAction?.kind === 'preserve') {
      next.reasoning_opaque = opaqueAction.value;
    } else if (opaqueAction?.kind === 'remove') {
      delete next.reasoning_opaque;
    }

    if (detailActions.size > 0 && Array.isArray(assistant.reasoning_details)) {
      const reasoningDetails = assistant.reasoning_details.flatMap((detail, detailIndex) => {
        const action = detailActions.get(detailIndex);
        if (action === undefined) return [detail];
        if (!isEncryptedReasoningDetail(detail)) {
          throw new Error(`Recorded encrypted reasoning detail is missing at index ${detailIndex}`);
        }
        const { [OPAQUE_BLOB_AFFINITY]: _detailAffinity, ...cleanDetail } = detail;
        if (action.kind === 'remove') return [];
        return [{ ...cleanDetail, data: action.value }];
      });
      if (reasoningDetails.length === 0) {
        delete next.reasoning_details;
      } else {
        next.reasoning_details = reasoningDetails;
      }
    }

    return next;
  });

  return { ...payload, messages: nextMessages };
};
