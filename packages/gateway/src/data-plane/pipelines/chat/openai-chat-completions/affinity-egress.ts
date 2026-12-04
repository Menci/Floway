import { openaiChatCompletionsFacts } from './encode-http.ts';
import {
  affinityIdentityForCandidate,
  type AffinityEgressOptions,
} from '../common/index.ts';
import {
  ok,
  required,
  type ManagedStream,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
  isOpenAIChatCompletionsTerminalFinishReason,
  type OpenAIChatCompletionsAssistantDeltaEx,
  type OpenAIChatCompletionsStreamEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type { StreamWrapperScope, UpstreamStreamError } from '@floway-dev/upstream';

export interface EncryptedReasoningDetail extends Record<string, unknown> {
  type: 'reasoning.encrypted';
  data: string;
}

export const isEncryptedReasoningDetail = (value: unknown): value is EncryptedReasoningDetail => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return 'type' in value && value.type === 'reasoning.encrypted' && 'data' in value && typeof value.data === 'string';
};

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

const wrapReasoningDetails = async (value: unknown, options: AffinityEgressOptions): Promise<unknown> => {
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

export const wrapOpenAIChatCompletionsAffinityEgress = (
  scope: StreamWrapperScope,
  source: ManagedStream<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>,
  options: AffinityEgressOptions,
): ManagedStream<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError> =>
  scope.wrapStream(source, cursor => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>> {
    // One choice is one logical assistant element, so its carrier frame before
    // finish_reason (or native completion when finish_reason is absent) is both
    // the turn prefix and final opaque snapshot.
    const choices = new Map<number, ChoiceState>();
    let lastEvent: OpenAIChatCompletionsStreamEvent | undefined;
    let failed = false;

    try {
      for await (const item of cursor) {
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

          if (!isOpenAIChatCompletionsTerminalFinishReason(finishReason)) {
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
          yield ok(eventWithChoices(lastEvent, wrappedChoices, false));
        }
      }
    } finally {
      cursor.discard();
    }
  })());

export const openaiChatCompletionsAffinityEgressStage = openaiChatCompletionsFacts.defineStage({
  name: 'openai-chat-completions:affinity-egress',
  through: {
    request: {
      needs: { candidate: required },
    },
    response: {
      needs: { outcome: required },
      provides: { outcome: required },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const wrapped = wrapOpenAIChatCompletionsAffinityEgress(scope, answer.outcome.stream, {
      codec: scope.services.affinityCodec,
      affinity: affinityIdentityForCandidate(facts.candidate),
    });
    return {
      ...answer,
      outcome: { kind: 'stream', stream: wrapped },
    };
  },
});
