import {
  hashOpenAIResponsesItem,
  openaiResponsesItemId,
} from './items.ts';
import {
  completeOpenAIResponsesEventResource,
  extractResponseResourceRequestDefaults,
  type ResponseResourceSources,
} from './response-resource.ts';
import {
  createOpenAIResponsesHttpStore,
  expandPreviousResponseId,
  hydrateOpenAIResponsesPayload,
  type OpenAIResponsesStatefulStore,
  type OpenAIResponsesWebSocketSession,
} from './session-store.ts';
import type { StoredOpenAIResponsesItem } from '../../../../../repo/types.ts';
import { protocolError, type GatewayServices } from '../../../common/index.ts';
import {
  createStream,
  ok,
  type Err,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { OpenAIErrorBodyEx } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesPayload,
  type ClientOpenAIResponsesStreamEvent,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesErrorBodyEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { OperationError, OperationStreamError } from '@floway-dev/upstream';

type OpenAIResponsesSessionError =
  | { readonly kind: 'previous_response_not_found'; readonly previousResponseId: string }
  | { readonly kind: 'item_not_found'; readonly itemId: string };

// Structured domain error descriptors matching OpenAI Responses wire status and
// error fields byte-for-byte so HTTP and WebSocket render from one source.
// - https://github.com/cline/cline/issues/9399
// - https://github.com/microsoft/semantic-kernel/issues/13128
// - https://github.com/router-for-me/CLIProxyAPI/issues/999
// - https://github.com/openai/openai-agents-python/issues/2020
export const describeOpenAIResponsesSessionError = (
  error: OpenAIResponsesSessionError,
): { readonly status: 400 | 404; readonly error: OpenAIErrorBodyEx['error'] } => (
  error.kind === 'previous_response_not_found'
    ? {
        status: 400,
        error: {
          message: `Previous response with id '${error.previousResponseId}' not found.`,
          type: 'invalid_request_error',
          param: 'previous_response_id',
          code: 'previous_response_not_found',
        },
      }
    : {
        status: 404,
        error: {
          message: `Item with id '${error.itemId}' not found.`,
          type: 'invalid_request_error',
          param: 'input',
          code: null,
        },
      }
);

export const sessionErrorToOperationError = (
  error: OpenAIResponsesSessionError,
): Err<OperationError<OpenAIResponsesErrorBodyEx>> => {
  const described = describeOpenAIResponsesSessionError(error);
  return protocolError(described.status, { error: described.error });
};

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

export const resolveSessionInput = async <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input' | 'previous_response_id' | 'store'>,
>(
  originalPayload: TPayload,
  services: GatewayServices,
  wsSession?: OpenAIResponsesWebSocketSession,
): Promise<
  | {
    readonly ok: true;
    readonly session: {
      readonly store: OpenAIResponsesStatefulStore;
      readonly hydratedPayload: TPayload;
    };
  }
  | { readonly ok: false; readonly error: OpenAIResponsesSessionError }
> => {
  const statePolicy = {
    apiKeyId: services.auth.apiKey.id,
    retentionSeconds: services.auth.clientSettings.openaiResponsesRetentionSeconds.value,
  };
  const store = wsSession !== undefined
    ? wsSession.createStore(
        services.gatewayRepo,
        statePolicy,
        services.startedAt,
        originalPayload.store ?? undefined,
      )
    : createOpenAIResponsesHttpStore(
        services.gatewayRepo,
        statePolicy,
        services.startedAt,
        originalPayload.store ?? undefined,
      );

  const expanded = await expandPreviousResponseId(originalPayload, store);
  if (!expanded.ok) {
    services.dump?.error('gateway');
    return {
      ok: false,
      error: { kind: 'previous_response_not_found', previousResponseId: expanded.previousResponseId },
    };
  }

  await store.loadInputItems(expanded.payload.input, originalPayload.input);
  const hydrated = hydrateOpenAIResponsesPayload(expanded.payload, store);
  if (!hydrated.ok) {
    services.dump?.error('gateway');
    return {
      ok: false,
      error: { kind: 'item_not_found', itemId: hydrated.itemId },
    };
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

// Shared per-turn output item & snapshot committer used by both the HTTP
// session stream wrapper and the WebSocket session state machine. Complete
// output items become reusable at their first `output_item.done` frame, while
// the response snapshot commits before the terminal frame (or on interrupt) so
// an immediate follow-up `previous_response_id` observes the committed state.
export const createOpenAIResponsesTurnCommitter = (
  store: OpenAIResponsesStatefulStore,
  responseId: string,
) => {
  const finalizedOutputIds = new Map<number, string>();
  let sawCompactionItem = false;
  let committedTerminal = false;

  const orderedOutputIds = (): string[] =>
    [...finalizedOutputIds]
      .sort(([left], [right]) => left - right)
      .map(([, id]) => id);

  return {
    writesState: store.writesState,
    observeOutputItemAdded: (item: OpenAIResponsesOutputItemEx): void => {
      requireMessageId(item);
    },
    persistOutputItemDone: async (item: OpenAIResponsesOutputItemEx, outputIndex: number): Promise<void> => {
      requireMessageId(item);
      if (!store.writesState) return;
      if (isOpenAIResponsesCompactionItem(item)) sawCompactionItem = true;
      if (finalizedOutputIds.has(outputIndex)) return;
      const row = await finalizedRowForItem(store.apiKeyId, item);
      await store.persistOutputItem(row);
      finalizedOutputIds.set(outputIndex, row.id);
    },
    commitNormalTerminal: async (response: OpenAIResponsesResultEx): Promise<void> => {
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

export type OpenAIResponsesTurnCommitter = ReturnType<typeof createOpenAIResponsesTurnCommitter>;

export const isOpenAIResponsesSessionLifecycleEvent = (
  type: OpenAIResponsesStreamEventEx['type'],
): boolean =>
  type === 'response.queued'
  || type === 'response.created'
  || type === 'response.in_progress'
  || type === 'response.output_item.added'
  || type === 'response.output_item.done'
  || type === 'response.completed'
  || type === 'response.incomplete'
  || type === 'response.failed';

// Single shared stream-event persistence and resource-completion transition
// used by both HTTP (`wrapOpenAIResponsesSessionOutputStream`) and WebSocket
// (`deliverWebSocketTurnStream`).
export const applyOpenAIResponsesSessionEvent = async (
  rawEvent: OpenAIResponsesStreamEventEx,
  options: {
    readonly committer: OpenAIResponsesTurnCommitter;
    readonly responseId: string;
    readonly resourceSources: ResponseResourceSources;
  },
): Promise<{
  readonly event: ClientOpenAIResponsesStreamEvent;
  readonly terminal: boolean;
}> => {
  const { committer, responseId, resourceSources } = options;
  const complete = (event: OpenAIResponsesStreamEventEx): ClientOpenAIResponsesStreamEvent =>
    completeOpenAIResponsesEventResource(event, resourceSources);
  const withResponseId = (response: OpenAIResponsesResultEx): OpenAIResponsesResultEx => ({
    ...response,
    id: responseId,
  });

  if (
    rawEvent.type === 'response.queued'
    || rawEvent.type === 'response.created'
    || rawEvent.type === 'response.in_progress'
  ) {
    return {
      event: complete({ ...rawEvent, response: withResponseId(rawEvent.response) }),
      terminal: false,
    };
  }

  if (rawEvent.type === 'response.output_item.added') {
    committer.observeOutputItemAdded(rawEvent.item);
    return { event: rawEvent as ClientOpenAIResponsesStreamEvent, terminal: false };
  }

  if (rawEvent.type === 'response.output_item.done') {
    await committer.persistOutputItemDone(rawEvent.item, rawEvent.output_index);
    return { event: rawEvent as ClientOpenAIResponsesStreamEvent, terminal: false };
  }

  if (rawEvent.type === 'response.completed' || rawEvent.type === 'response.incomplete') {
    await committer.commitNormalTerminal(rawEvent.response);
    return {
      event: complete({ ...rawEvent, response: withResponseId(rawEvent.response) }),
      terminal: true,
    };
  }

  if (rawEvent.type === 'response.failed') {
    return {
      event: complete({ ...rawEvent, response: withResponseId(rawEvent.response) }),
      terminal: true,
    };
  }

  return { event: rawEvent as ClientOpenAIResponsesStreamEvent, terminal: false };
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
  // Extract only scalar/config request defaults before creating the stream so
  // `originalRequest.input` becomes eligible for GC as soon as the stage returns.
  const resourceSources: ResponseResourceSources = {
    request: extractResponseResourceRequestDefaults(originalRequest),
    createdAt,
    stored: store.writesState,
  };

  return createStream(scope, producer =>
    (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
      const reader = producer.open(source);
      const committer = createOpenAIResponsesTurnCommitter(store, responseId);
      let sawTerminal = false;

      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (sawTerminal) continue;

          if (!isOpenAIResponsesSessionLifecycleEvent(item.value.type)) {
            yield item;
            continue;
          }

          const applied = await applyOpenAIResponsesSessionEvent(item.value, {
            committer,
            responseId,
            resourceSources,
          });
          if (applied.terminal) sawTerminal = true;
          yield ok(applied.event as OpenAIResponsesStreamEventEx);
          // Keep draining `reader` past terminal frames to native `{ done: true }`
          // so target metering and performance settle cleanly before teardown.
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [source] });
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
