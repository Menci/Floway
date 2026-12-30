import type { GatewayServices } from '../../../common/index.ts';
import {
  affinityCodecFor,
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../common/index.ts';
import {
  isArrayAffinityCarrierEntry,
  OPENAI_CHAT_COMPLETIONS_ARRAY_AFFINITY_CARRIERS,
  type OpenAIChatCompletionsArrayAffinityCarrier,
} from '../lib/affinity.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { OpenAIChatCompletionsRoundTripSidecar } from '@floway-dev/gateway-contracts';
import { requireNonNegativeSafeJsonInteger } from '@floway-dev/json-shared';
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
import {
  isOpenAIChatCompletionsErrorEvent,
  isOpenAIChatCompletionsTerminalFinishReason,
  type OpenAIChatCompletionsAssistantDeltaEx,
  type OpenAIChatCompletionsStreamEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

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

const wrapArrayAffinityCarrier = async (
  value: unknown,
  carrier: OpenAIChatCompletionsArrayAffinityCarrier,
  options: AffinityEgressOptions,
): Promise<unknown> => {
  if (!Array.isArray(value)) return value;
  return await Promise.all(value.map(async entry => {
    if (!isArrayAffinityCarrierEntry(entry, carrier.entryType)) return entry;
    return {
      ...entry,
      data: await options.codec.wrap(entry.data, options.affinity, carrier.domain),
    };
  }));
};

const wrapOpenAIChatCompletionsAffinityEgress = <S>(
  scope: StageScope<S>,
  source: Stream<OpenAIChatCompletionsStreamEventEx, OperationStreamError>,
  options: AffinityEgressOptions & { readonly sidecarMode: Exclude<OpenAIChatCompletionsRoundTripSidecar, 'off'> },
): Stream<OpenAIChatCompletionsStreamEventEx, OperationStreamError> =>
  createStream(scope, producer => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>> {
    const reader = producer.open(source);
    const synthesizeReasoningOpaque = options.sidecarMode !== 'thinking_blocks';
    // When stamping `reasoning_opaque` (either wrapping an upstream-emitted
    // opaque blob or synthesizing one when `synthesizeReasoningOpaque` holds),
    // one choice is one logical assistant element, so its carrier frame before
    // `finish_reason` (or native completion when `finish_reason` is absent) is
    // both the turn prefix and final opaque snapshot.
    const choices = new Map<number, ChoiceState>();
    let lastEvent: OpenAIChatCompletionsStreamEvent | undefined;
    let failed = false;

    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }

        if (isOpenAIChatCompletionsErrorEvent(item.value)) {
          failed = true;
          yield item;
          continue;
        }

        const event = item.value;
        lastEvent = event;

        const visibleChoices: StreamingChoice[] = [];
        const finishingChoices: Array<{
          readonly index: number;
          readonly finishReason: NonNullable<StreamingChoice['finish_reason']>;
          readonly state: ChoiceState;
        }> = [];

        for (const choice of event.choices) {
          const { index: rawIndex, delta: sourceDelta, finish_reason: finishReason, ...choiceExtras } = choice;
          const index = requireNonNegativeSafeJsonInteger(rawIndex, 'Chat Completions choice index');
          const previous = choices.get(index);
          const state = previous === undefined || previous.finished ? { finished: false } : previous;
          choices.set(index, state);

          let delta: OpenAIChatCompletionsAssistantDeltaEx = sourceDelta as OpenAIChatCompletionsAssistantDeltaEx;
          if (Object.hasOwn(delta, 'reasoning_opaque')) {
            const { reasoning_opaque: opaque, ...rest } = delta;
            if (typeof opaque === 'string') {
              state.opaque = opaque;
              delta = rest;
            } else if (synthesizeReasoningOpaque) {
              delta = rest;
            }
          }
          for (const carrier of OPENAI_CHAT_COMPLETIONS_ARRAY_AFFINITY_CARRIERS) {
            if (Object.hasOwn(delta, carrier.field)) {
              delta = { ...delta, [carrier.field]: await wrapArrayAffinityCarrier(delta[carrier.field], carrier, options) };
            }
          }
          const hasVisibleProjection = Object.keys(delta).length > 0 || Object.keys(choiceExtras).length > 0;

          if (!isOpenAIChatCompletionsTerminalFinishReason(finishReason)) {
            if (hasVisibleProjection) {
              visibleChoices.push({ index, ...choiceExtras, delta, finish_reason: null } as StreamingChoice);
            }
            continue;
          }

          if (!synthesizeReasoningOpaque && state.opaque === undefined) {
            state.finished = true;
            visibleChoices.push({ index, ...choiceExtras, delta, finish_reason: finishReason } as StreamingChoice);
            continue;
          }

          if (hasVisibleProjection) {
            visibleChoices.push({ index, ...choiceExtras, delta, finish_reason: null } as StreamingChoice);
          }
          finishingChoices.push({ index, finishReason, state });
        }

        if (visibleChoices.length > 0 || event.choices.length === 0 || hasOptionalChunkFields(event)) {
          yield ok(eventWithChoices(event, visibleChoices, true));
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
        yield ok(eventWithChoices(event, wrappedChoices, false));

        const finishedChoices = finishingChoices.map(({ index, finishReason, state }) => {
          state.finished = true;
          return { index, delta: {}, finish_reason: finishReason };
        });
        yield ok(eventWithChoices(event, finishedChoices, false));
      }

      if (producer.signal.aborted) return;
      if (!failed && lastEvent !== undefined) {
        const unfinished = [...choices.entries()].filter(
          ([, state]) => !state.finished && (synthesizeReasoningOpaque || state.opaque !== undefined),
        );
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
          yield ok(eventWithChoices(lastEvent, wrappedChoices, false));
        }
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [source] });

export const stampOpenAIChatCompletionsAffinityEgressStage = defineStep({
  name: 'gateway:openai-chat-completions:stamp-affinity-egress',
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
      response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const sidecarMode = scope.services.auth.clientSettings.openaiChatCompletionsRoundTripSidecar.value;
    if (sidecarMode === 'off') return res;

    const { head, body } = res.response.value;
    const wrapped = wrapOpenAIChatCompletionsAffinityEgress(scope, body, {
      codec: affinityCodecFor(scope.services.auth),
      affinity: affinityIdentity(req.upstream, req.model, req.candidate.rules),
      sidecarMode,
    });
    return {
      ...res,
      response: operationOk(head, wrapped),
    };
  },
});
