import {
  defineAffinityRequest,
  isIncompatibleAffinityProjection,
  projectOptionalAffinityBlob,
  type AffinityCodec,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
} from '../../common/index.ts';
import type {
  OpenAIChatCompletionsAssistantMessageEx,
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';

export interface EncryptedReasoningDetail extends Record<string, unknown> {
  type: 'reasoning.encrypted';
  data: string;
}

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

export const analyzeOpenAIChatCompletionsAffinity = async (
  payload: OpenAIChatCompletionsPayloadEx,
  codec: AffinityCodec,
): Promise<AffinityRequestAnalysis<OpenAIChatCompletionsPayloadEx>> => {
  const locations: Array<{
    readonly index: number;
    readonly opaque: DecodedAffinityBlob | undefined;
    readonly details: Map<number, DecodedAffinityBlob>;
  }> = [];

  for (const [index, message] of payload.messages.entries()) {
    if (message.role !== 'assistant') continue;
    const extensions = message as OpenAIChatCompletionsAssistantMessageEx;
    const opaque = typeof extensions.reasoning_opaque === 'string'
      ? await codec.unwrap(extensions.reasoning_opaque, 'openai-chat-completions.reasoning_opaque')
      : undefined;
    const details = new Map<number, DecodedAffinityBlob>();
    if (Array.isArray(extensions.reasoning_details)) {
      for (const [detailIndex, detail] of extensions.reasoning_details.entries()) {
        if (!isEncryptedReasoningDetail(detail)) continue;
        details.set(
          detailIndex,
          await codec.unwrap(detail.data, 'openai-chat-completions.reasoning_details.reasoning.encrypted.data'),
        );
      }
    }
    if (opaque !== undefined || details.size > 0) locations.push({ index, opaque, details });
  }

  if (locations.length === 0) {
    return defineAffinityRequest([], () => ({
      kind: 'accepted',
      degrades: false,
      preferred: true,
      materialize: () => payload,
    }));
  }

  return defineAffinityRequest([], candidate => {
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
        index,
        opaqueProjection,
        detailProjections,
        dropsReasoning,
        degrades: (dropsReasoning && hasReasoning)
          || projections.some(projection => projection.kind === 'remove' && projection.degrades),
        preferred: projections.every(projection => projection.preferred),
      };
    });
    const messagePlan = new Map(messages.map(entry => [entry.index, entry]));

    return {
      kind: 'accepted',
      degrades: messages.some(message => message.degrades),
      preferred: messages.every(message => message.preferred),
      materialize: () => {
        const nextMessages = payload.messages.map((message, index): OpenAIChatCompletionsMessage => {
          const plan = messagePlan.get(index);
          if (plan === undefined) return message;
          const assistant = message as OpenAIChatCompletionsAssistantMessageEx;

          if (plan.dropsReasoning) {
            const cleaned: Record<string, unknown> = { ...assistant };
            delete cleaned.reasoning_opaque;
            for (const field of REASONING_FIELDS) delete cleaned[field];
            return cleaned as unknown as OpenAIChatCompletionsMessage;
          }

          let next: Record<string, unknown> = { ...assistant };
          if (plan.opaqueProjection?.kind === 'preserve') {
            next.reasoning_opaque = plan.opaqueProjection.value;
          } else if (plan.opaqueProjection?.kind === 'remove') {
            delete next.reasoning_opaque;
          }

          if (plan.detailProjections.size > 0) {
            if (!Array.isArray(assistant.reasoning_details)) {
              throw new Error('OpenAI Chat Completions affinity expected reasoning details');
            }
            const reasoningDetails = assistant.reasoning_details.flatMap((detail, detailIndex) => {
              const projection = plan.detailProjections.get(detailIndex);
              if (projection === undefined) return [detail];
              if (projection.kind === 'remove') return [];
              if (!isEncryptedReasoningDetail(detail)) {
                throw new Error(`Recorded encrypted reasoning detail is missing at index ${detailIndex}`);
              }
              return [{ ...detail, data: projection.value }];
            });
            if (reasoningDetails.length === 0) {
              const { reasoning_details: _removed, ...rest } = next;
              next = rest;
            } else {
              next.reasoning_details = reasoningDetails;
            }
          }

          return next as unknown as OpenAIChatCompletionsMessage;
        });

        return { ...payload, messages: nextMessages };
      },
    };
  });
};
