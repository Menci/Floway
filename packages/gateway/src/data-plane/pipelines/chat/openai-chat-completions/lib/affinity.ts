import {
  defineAffinityRequest,
  isIncompatibleAffinityProjection,
  projectOptionalAffinityBlob,
  type AffinityCodec,
  type AffinityEgressOptions,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
  type OptionalAffinityBlobProjection,
} from '../../common/lib/round-trip.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result, StreamCursor } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  openaiChatCompletionsErrorPayloadMessage,
  type OpenAIChatCompletionsAssistantDeltaEx,
  type OpenAIChatCompletionsAssistantMessageEx,
  type OpenAIChatCompletionsMessage,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';

interface EncryptedReasoningDetail extends Record<string, unknown> {
  readonly type: 'reasoning.encrypted';
  readonly data: string;
}

const isEncryptedReasoningDetail = (value: unknown): value is EncryptedReasoningDetail => {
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

const omitKeys = <T extends Record<string, unknown>>(
  source: T,
  omitted: ReadonlySet<string>,
): T => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!omitted.has(key)) out[key] = value;
  }
  return out as T;
};

const DROPPED_REASONING_KEYS = new Set<string>(['reasoning_opaque', ...REASONING_FIELDS]);

export const analyzeOpenAIChatCompletionsAffinity = async (
  payload: OpenAIChatCompletionsPayloadEx,
  codec: AffinityCodec,
): Promise<AffinityRequestAnalysis<OpenAIChatCompletionsPayloadEx>> => {
  const locations: Array<{
    readonly index: number;
    readonly opaque: DecodedAffinityBlob | undefined;
    readonly details: ReadonlyMap<number, DecodedAffinityBlob>;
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
    if (opaque !== undefined || details.size > 0) {
      locations.push({ index, opaque, details });
    }
  }

  return defineAffinityRequest([], candidate => {
    if (locations.length === 0) {
      return {
        kind: 'accepted',
        degrades: false,
        preferred: true,
        materialize: () => payload,
      };
    }

    const messagePlans = locations.map(({ index, opaque, details }) => {
      const opaqueProjection = opaque === undefined ? undefined : projectOptionalAffinityBlob(opaque, candidate);
      const detailProjections = new Map<number, OptionalAffinityBlobProjection>(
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
        degrades: (dropsReasoning && hasReasoning) || projections.some(projection => projection.kind === 'remove' && projection.degrades),
        preferred: projections.every(projection => projection.preferred),
      };
    });

    const planByIndex = new Map(messagePlans.map(plan => [plan.index, plan]));

    return {
      kind: 'accepted',
      degrades: messagePlans.some(plan => plan.degrades),
      preferred: messagePlans.every(plan => plan.preferred),
      materialize: () => {
        // Rebuild only along changed message paths so untouched branches stay
        // shared by reference and `JSON.rawJSON` tokens survive intact.
        const nextMessages = payload.messages.map((sourceMessage, index): OpenAIChatCompletionsMessage => {
          const plan = planByIndex.get(index);
          if (plan === undefined) return sourceMessage;

          const message = sourceMessage as OpenAIChatCompletionsAssistantMessageEx;
          if (plan.dropsReasoning) {
            return omitKeys(message as unknown as Record<string, unknown>, DROPPED_REASONING_KEYS) as unknown as OpenAIChatCompletionsMessage;
          }

          let nextMessage: Record<string, unknown> = { ...(message as unknown as Record<string, unknown>) };
          if (plan.opaqueProjection?.kind === 'preserve') {
            nextMessage.reasoning_opaque = plan.opaqueProjection.value;
          } else if (plan.opaqueProjection?.kind === 'remove') {
            const { reasoning_opaque: _removed, ...rest } = nextMessage;
            nextMessage = rest;
          }

          if (plan.detailProjections.size > 0) {
            if (!Array.isArray(message.reasoning_details)) {
              throw new Error('OpenAI Chat Completions affinity expected reasoning details');
            }
            const reasoningDetails = message.reasoning_details.flatMap((detail, detailIndex) => {
              const projection = plan.detailProjections.get(detailIndex);
              if (projection === undefined) return [detail];
              if (projection.kind === 'remove') return [];
              if (!isEncryptedReasoningDetail(detail)) {
                throw new Error(`Recorded encrypted reasoning detail is missing at index ${detailIndex}`);
              }
              return [{ ...detail, data: projection.value }];
            });
            if (reasoningDetails.length === 0) {
              const { reasoning_details: _removed, ...rest } = nextMessage;
              nextMessage = rest;
            } else {
              nextMessage.reasoning_details = reasoningDetails;
            }
          }

          return nextMessage as unknown as OpenAIChatCompletionsMessage;
        });

        return {
          ...payload,
          messages: nextMessages,
        };
      },
    };
  });
};

// --- Egress affinity wrapping ---

interface ChoiceState {
  opaque?: string;
  finished: boolean;
}

type StreamingChoice = OpenAIChatCompletionsStreamEvent['choices'][number];
const REQUIRED_CHUNK_KEYS = new Set(['id', 'object', 'created', 'model', 'choices']);

const eventWithChoices = (
  event: OpenAIChatCompletionsStreamEvent,
  choices: StreamingChoice[],
  includeOriginalFields: boolean,
): OpenAIChatCompletionsStreamEvent => {
  const { id, object, created, model, choices: _choices, ...optional } = event;
  return {
    id,
    object,
    created,
    model,
    choices,
    ...(includeOriginalFields ? optional : {}),
  };
};

const hasOptionalChunkFields = (event: OpenAIChatCompletionsStreamEvent): boolean =>
  Object.keys(event).some(key => !REQUIRED_CHUNK_KEYS.has(key));

const wrapReasoningDetails = async (
  value: unknown,
  options: AffinityEgressOptions,
): Promise<unknown> => {
  if (!Array.isArray(value)) return value;
  return await Promise.all(value.map(async detail => {
    if (!isEncryptedReasoningDetail(detail)) return detail;
    return {
      ...detail,
      data: await options.codec.wrap(
        detail.data,
        options.affinity,
        'openai-chat-completions.reasoning_details.reasoning.encrypted.data',
      ),
    };
  }));
};

export const wrapOpenAIChatCompletionsAffinityStream = async function* (
  cursor: StreamCursor<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>,
  options: AffinityEgressOptions,
): AsyncGenerator<Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>, void, unknown> {
  // One choice is one logical assistant element, so its carrier frame before
  // finish_reason (or native completion when finish_reason is absent) carries
  // the turn's wrapped opaque snapshot.
  const choices = new Map<number, ChoiceState>();
  let lastEvent: OpenAIChatCompletionsStreamEvent | undefined;
  let failed = false;

  try {
    for await (const item of cursor) {
      if (!item.ok) {
        failed = true;
        yield item;
        return;
      }

      const event = item.value;
      if (openaiChatCompletionsErrorPayloadMessage(event) !== null) {
        failed = true;
        yield item;
        continue;
      }
      lastEvent = event;

      const visibleChoices: StreamingChoice[] = [];
      const finishingChoices: Array<{
        readonly index: number;
        readonly finishReason: NonNullable<StreamingChoice['finish_reason']>;
        readonly state: ChoiceState;
      }> = [];

      for (const choice of event.choices) {
        const { index, delta: sourceDelta, finish_reason: finishReason, ...choiceExtras } = choice;
        const previous = choices.get(index);
        const state = previous === undefined || previous.finished ? { finished: false } : previous;
        choices.set(index, state);

        const { reasoning_opaque: opaque, ...sourceVisibleDelta } = sourceDelta as OpenAIChatCompletionsAssistantDeltaEx;
        if (typeof opaque === 'string') state.opaque = opaque;
        const delta = Object.hasOwn(sourceVisibleDelta, 'reasoning_details')
          ? { ...sourceVisibleDelta, reasoning_details: await wrapReasoningDetails(sourceVisibleDelta.reasoning_details, options) }
          : sourceVisibleDelta;
        const hasVisibleProjection = Object.keys(delta).length > 0 || Object.keys(choiceExtras).length > 0;

        if (finishReason == null) {
          if (hasVisibleProjection) {
            visibleChoices.push({ index, ...choiceExtras, delta, finish_reason: null } as StreamingChoice);
          }
          continue;
        }

        if (hasVisibleProjection) {
          visibleChoices.push({ index, ...choiceExtras, delta, finish_reason: null } as StreamingChoice);
        }
        finishingChoices.push({ index, finishReason, state });
      }

      if (visibleChoices.length > 0 || event.choices.length === 0 || hasOptionalChunkFields(event)) {
        yield { ok: true, value: eventWithChoices(event, visibleChoices, true) };
      }

      if (finishingChoices.length === 0) continue;

      const wrappedChoices = await Promise.all(finishingChoices.map(async ({ index, state }) => ({
        index,
        delta: {
          reasoning_opaque: await options.codec.wrap(
            state.opaque,
            options.affinity,
            'openai-chat-completions.reasoning_opaque',
          ),
        } as OpenAIChatCompletionsAssistantDeltaEx,
        finish_reason: null,
      })));
      yield { ok: true, value: eventWithChoices(event, wrappedChoices, false) };

      const finishedChoices = finishingChoices.map(({ index, finishReason, state }) => {
        state.finished = true;
        return { index, delta: {}, finish_reason: finishReason };
      });
      yield { ok: true, value: eventWithChoices(event, finishedChoices, false) };
    }

    if (!failed && lastEvent !== undefined) {
      const unfinished = [...choices.entries()].filter(([, state]) => !state.finished);
      if (unfinished.length > 0) {
        const wrappedChoices = await Promise.all(unfinished.map(async ([index, state]) => {
          state.finished = true;
          return {
            index,
            delta: {
              reasoning_opaque: await options.codec.wrap(
                state.opaque,
                options.affinity,
                'openai-chat-completions.reasoning_opaque',
              ),
            } as OpenAIChatCompletionsAssistantDeltaEx,
            finish_reason: null,
          } satisfies StreamingChoice;
        }));
        yield { ok: true, value: eventWithChoices(lastEvent, wrappedChoices, false) };
      }
    }
  } finally {
    cursor.discard();
  }
};
