import {
  hashOpenAIResponsesItem,
  openaiResponsesItemId,
} from './items.ts';
import { completeOpenAIResponsesEventResource } from './response-resource.ts';
import {
  createOpenAIResponsesHttpStore,
  expandPreviousResponseId,
  hydrateOpenAIResponsesPayload,
  itemNotFoundError,
  previousResponseNotFoundError,
  type OpenAIResponsesStatefulStore,
  type OpenAIResponsesWebSocketSession,
} from './session-store.ts';
import type { StoredOpenAIResponsesItem } from '../../../../../repo/types.ts';
import type { GatewayServices } from '../../../common/index.ts';
import {
  ok,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { OperationErrorResponse, OperationStreamError } from '@floway-dev/upstream';

const requireMessageId = (item: OpenAIResponsesOutputItemEx): void => {
  if (item.type === 'message' && (typeof item.id !== 'string' || item.id.length === 0)) {
    throw new TypeError('OpenAI Responses message output has no id');
  }
};

const finalizedRowForItem = async (
  apiKeyId: string,
  item: OpenAIResponsesOutputItemEx,
): Promise<StoredOpenAIResponsesItem> => {
  const id = openaiResponsesItemId(item);
  if (id === null) throw new TypeError(`OpenAI Responses ${item.type} output has no id`);
  return {
    id,
    apiKeyId,
    payload: { item },
    itemHash: await hashOpenAIResponsesItem(item),
    refreshedAt: Date.now(),
  };
};

export interface ResolvedSessionInput<
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input' | 'previous_response_id' | 'store'>,
> {
  readonly store: OpenAIResponsesStatefulStore;
  readonly hydratedPayload: TPayload;
}

export const resolveSessionInput = async <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input' | 'previous_response_id' | 'store'>,
>(
  originalPayload: TPayload,
  services: GatewayServices,
  wsSession?: OpenAIResponsesWebSocketSession,
): Promise<
  | { readonly ok: true; readonly session: ResolvedSessionInput<TPayload> }
  | { readonly ok: false; readonly outcome: OperationErrorResponse<OpenAIErrorBody> }
> => {
  const store = wsSession !== undefined
    ? wsSession.createStore(
        services.gatewayRepo,
        services.auth.apiKey,
        services.startedAt,
        originalPayload.store ?? undefined,
      )
    : createOpenAIResponsesHttpStore(
        services.gatewayRepo,
        services.auth.apiKey,
        services.startedAt,
        originalPayload.store ?? undefined,
      );

  const expanded = await expandPreviousResponseId(originalPayload, store);
  if (!expanded.ok) {
    services.dump?.error('gateway');
    return { ok: false, outcome: previousResponseNotFoundError(expanded.previousResponseId) };
  }

  await store.loadInputItems(expanded.payload.input, originalPayload.input);
  const hydrated = hydrateOpenAIResponsesPayload(expanded.payload, store);
  if (!hydrated.ok) {
    services.dump?.error('gateway');
    return { ok: false, outcome: itemNotFoundError(hydrated.itemId) };
  }

  // Stage user-supplied items from the original payload (not the expanded
  // `item_reference` prefix) so the next snapshot appends only new user items.
  await store.stageInputItems(originalPayload.input);

  return {
    ok: true,
    session: {
      store,
      hydratedPayload: hydrated.payload,
    },
  };
};

export interface OpenAIResponsesTurnCommitter {
  readonly writesState: boolean;
  observeOutputItemAdded(item: OpenAIResponsesOutputItemEx): void;
  persistOutputItemDone(item: OpenAIResponsesOutputItemEx, outputIndex: number): Promise<void>;
  commitNormalTerminal(response: OpenAIResponsesResultEx): Promise<void>;
  commitInterrupted(): Promise<void>;
}

// Shared per-turn output item & snapshot committer used by both the HTTP
// session stream wrapper and the WebSocket session state machine. Complete
// output items become reusable at their first `output_item.done` frame, while
// the response snapshot commits before the terminal frame (or on interrupt) so
// an immediate follow-up `previous_response_id` observes the committed state.
export const createOpenAIResponsesTurnCommitter = (
  store: OpenAIResponsesStatefulStore,
  responseId: string,
): OpenAIResponsesTurnCommitter => {
  const finalizedOutputIds = new Map<number, string>();
  let sawCompactionItem = false;
  let committedTerminal = false;

  const orderedOutputIds = (): string[] =>
    [...finalizedOutputIds]
      .sort(([left], [right]) => left - right)
      .map(([, id]) => id);

  return {
    writesState: store.writesState,
    observeOutputItemAdded: item => {
      requireMessageId(item);
    },
    persistOutputItemDone: async (item, outputIndex) => {
      requireMessageId(item);
      if (!store.writesState) return;
      if (isOpenAIResponsesCompactionItem(item)) sawCompactionItem = true;
      if (finalizedOutputIds.has(outputIndex)) return;
      const row = await finalizedRowForItem(store.apiKeyId, item);
      await store.persistOutputItem(row);
      finalizedOutputIds.set(outputIndex, row.id);
    },
    commitNormalTerminal: async response => {
      response.output.forEach(requireMessageId);
      if (!store.writesState || committedTerminal) return;
      const finalizedIds = new Set(finalizedOutputIds.values());
      response.output.forEach((outputItem, outputIndex) => {
        const id = openaiResponsesItemId(outputItem);
        if ((id === null || !finalizedIds.has(id)) && !finalizedOutputIds.has(outputIndex)) {
          throw new TypeError(
            `OpenAI Responses terminal output_index ${outputIndex} arrived before output_item.done`,
          );
        }
      });
      committedTerminal = true;
      await store.commitSnapshot(responseId, sawCompactionItem ? 'replace' : 'append', orderedOutputIds());
    },
    commitInterrupted: async () => {
      if (!store.writesState || committedTerminal) return;
      committedTerminal = true;
      await store.commitSnapshot(responseId, sawCompactionItem ? 'replace' : 'append', orderedOutputIds());
    },
  };
};

export const wrapOpenAIResponsesSessionOutputStream = <S>(
  scope: StageScope<S>,
  source: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
  options: {
    readonly store: OpenAIResponsesStatefulStore;
    readonly responseId: string;
    readonly originalRequest: CanonicalOpenAIResponsesPayload;
    readonly createdAt: number;
  },
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> => {
  const { store, responseId, originalRequest, createdAt } = options;
  const resourceSources = {
    request: originalRequest,
    createdAt,
    stored: store.writesState,
  };

  return transformStream(scope, source, reader =>
    (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
      const committer = createOpenAIResponsesTurnCommitter(store, responseId);
      let sawTerminal = false;

      const withResponseId = (response: OpenAIResponsesResultEx): OpenAIResponsesResultEx => ({
        ...response,
        id: responseId,
      });

      const emitCompletedResource = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx =>
        completeOpenAIResponsesEventResource(event, resourceSources) as OpenAIResponsesStreamEventEx;

      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (sawTerminal) continue;

          const event = item.value;

          if (
            event.type === 'response.queued'
            || event.type === 'response.created'
            || event.type === 'response.in_progress'
          ) {
            yield ok(emitCompletedResource({ ...event, response: withResponseId(event.response) }));
            continue;
          }

          if (event.type === 'response.output_item.added') {
            committer.observeOutputItemAdded(event.item);
            yield item;
            continue;
          }

          if (event.type === 'response.output_item.done') {
            await committer.persistOutputItemDone(event.item, event.output_index);
            yield item;
            continue;
          }

          if (event.type === 'response.completed' || event.type === 'response.incomplete') {
            await committer.commitNormalTerminal(event.response);
            sawTerminal = true;
            yield ok(emitCompletedResource({ ...event, response: withResponseId(event.response) }));
            // Keep draining `reader` to native `{ done: true }` so egress metering
            // and performance settle cleanly before host teardown.
            continue;
          }

          if (event.type === 'response.failed') {
            sawTerminal = true;
            yield ok(emitCompletedResource({ ...event, response: withResponseId(event.response) }));
            continue;
          }

          yield item;
        }
      } finally {
        reader.discard();
      }
    })());
};

export const persistCompactionOutput = async (
  store: OpenAIResponsesStatefulStore,
  result: OpenAIResponsesCompactionResultEx,
  responseId: string,
): Promise<OpenAIResponsesCompactionResultEx> => {
  const output = result.output as OpenAIResponsesOutputItemEx[];
  output.forEach(requireMessageId);

  if (store.writesState) {
    const finalizedIds: string[] = [];
    let sawCompactionItem = false;
    for (const item of output) {
      if (isOpenAIResponsesCompactionItem(item)) sawCompactionItem = true;
      const row = await finalizedRowForItem(store.apiKeyId, item);
      await store.persistOutputItem(row);
      finalizedIds.push(row.id);
    }
    await store.commitSnapshot(responseId, sawCompactionItem ? 'replace' : 'append', finalizedIds);
  }

  return {
    ...result,
    id: responseId,
  };
};
