import {
  createOpenAIResponsesHttpStore,
  expandPreviousResponseId,
  hydrateOpenAIResponsesPayload,
  type OpenAIResponsesStatefulStore,
  type OpenAIResponsesWebSocketSession,
} from './store.ts';
import {
  responsesPrefixHashKeyFor,
  type DeferredOpenAIResponsesHistory,
  type GatewayServices,
} from '../../../../common/index.ts';
import { isCollaborationLinkSensitiveItem } from '../collaboration-shim.ts';
import { containsCompactionTrigger } from '../compact.ts';
import type { OpenAIResponsesSessionError } from '../errors.ts';
import {
  hashOpenAIResponsesItem,
  openaiResponsesItemId,
} from '../items.ts';
import type { StoredOpenAIResponsesItem } from '@floway-dev/gateway-repo';
import {
  createStream,
  ok,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { PolyHashKey } from '@floway-dev/poly-hash';
import type { TextValue } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  computeUpstreamResponsesExpiresAt,
  type OpenAIResponsesUpstreamLinkTarget,
  type OperationStreamError,
} from '@floway-dev/upstream';

// Items that must remain visible in expanded history for downstream request
// shapers and shims on later turns: dynamic tool declarations (`additional_tools`,
// `tool_search_output`) and collaboration-shim-sensitive calls.
const requiresExpandedHistoryForFutureTurns = (item: {
  readonly type: string;
  readonly name?: unknown;
  readonly namespace?: unknown;
}): boolean =>
  item.type === 'additional_tools'
  || item.type === 'tool_search_output'
  || isCollaborationLinkSensitiveItem(item);

const requireMessageId = (item: OpenAIResponsesOutputItemEx): void => {
  if (item.type === 'message' && (typeof item.id !== 'string' || item.id.length === 0)) {
    throw new TypeError('OpenAI Responses message output has no id');
  }
};

const finalizedRowForItem = (
  apiKeyId: string,
  item: OpenAIResponsesOutputItemEx,
  polyHashKey: PolyHashKey,
): StoredOpenAIResponsesItem => {
  const id = openaiResponsesItemId(item);
  if (id === null) throw new TypeError(`OpenAI Responses ${item.type} output has no id`);
  return {
    id,
    apiKeyId,
    payload: { item },
    itemHash: hashOpenAIResponsesItem(item, polyHashKey),
    refreshedAt: Date.now(),
  };
};

interface DeferredSnapshotExpanderEntry {
  readonly expand: () => Promise<readonly StoredOpenAIResponsesItem[] | null>;
  promise: Promise<readonly StoredOpenAIResponsesItem[] | null> | null;
}

const deferredSnapshotExpanders = new WeakMap<DeferredOpenAIResponsesHistory, DeferredSnapshotExpanderEntry>();

export const expandDeferredOpenAIResponsesSnapshot = async (
  deferredHistory: DeferredOpenAIResponsesHistory,
): Promise<readonly StoredOpenAIResponsesItem[] | null> => {
  const entry = deferredSnapshotExpanders.get(deferredHistory);
  if (entry === undefined) {
    throw new Error(
      `Invariant broken: no deferred OpenAI Responses snapshot expander registered for "${deferredHistory.previousResponseId}"`,
    );
  }
  entry.promise ??= entry.expand();
  return await entry.promise;
};

export const resolveSessionInput = async <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload<TextValue>, 'input' | 'previous_response_id' | 'store' | 'conversation' | 'prompt'>,
>(
  originalPayload: TPayload,
  services: GatewayServices,
  options: {
    readonly allowDeferredHistory: boolean;
    readonly wsSession?: OpenAIResponsesWebSocketSession;
  },
): Promise<
  | {
    readonly ok: true;
    readonly session: {
      readonly store: OpenAIResponsesStatefulStore;
      readonly hydratedPayload: TPayload;
      readonly inputRequiresExpandedFutureHistory: boolean;
      readonly deferredHistory?: DeferredOpenAIResponsesHistory;
    };
  }
  | { readonly ok: false; readonly error: OpenAIResponsesSessionError }
> => {
  const statePolicy = {
    apiKeyId: services.auth.apiKey.id,
    retentionSeconds: services.auth.clientSettings.openaiResponsesRetentionSeconds.value,
    polyHashKey: responsesPrefixHashKeyFor(services.auth),
  };
  const { allowDeferredHistory, wsSession } = options;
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

  const previousResponseId = originalPayload.previous_response_id;
  const canAttemptDeferredHistory = allowDeferredHistory
    && typeof previousResponseId === 'string'
    && previousResponseId.length > 0
    && originalPayload.conversation == null
    && originalPayload.prompt == null
    && !originalPayload.input.some(item => item.type === 'item_reference')
    && !containsCompactionTrigger(originalPayload.input);

  if (canAttemptDeferredHistory) {
    const link = await services.gatewayRepo.openaiResponsesUpstreamLinks.lookup(
      statePolicy.apiKeyId,
      previousResponseId,
      Date.now(),
    );
    if (link !== null) {
      const deferred = await store.prepareDeferredSnapshot(previousResponseId);
      if (deferred === 'missing') {
        await services.gatewayRepo.openaiResponsesUpstreamLinks.delete(
          statePolicy.apiKeyId,
          previousResponseId,
        );
        services.dump?.error('gateway');
        return {
          ok: false,
          error: { kind: 'previous_response_not_found', previousResponseId },
        };
      }
      if (deferred === 'deferred') {
        await store.loadInputItems(originalPayload.input, originalPayload.input);
        const { previous_response_id: _previous, ...suffixWithoutPrevious } = originalPayload;
        const hydratedSuffix = hydrateOpenAIResponsesPayload(suffixWithoutPrevious as TPayload, store);
        if (!hydratedSuffix.ok) {
          throw new Error(
            `Invariant broken: deferred suffix unexpectedly contained unresolved item_reference "${hydratedSuffix.itemId}"`,
          );
        }
        store.stageInputItems(originalPayload.input);
        const deferredHistory: DeferredOpenAIResponsesHistory = {
          previousResponseId,
          link,
        };
        if (deferredSnapshotExpanders.has(deferredHistory)) {
          throw new Error(
            `Invariant broken: deferred OpenAI Responses snapshot expander already registered for "${previousResponseId}"`,
          );
        }
        deferredSnapshotExpanders.set(deferredHistory, {
          expand: () => store.expandDeferredSnapshot(),
          promise: null,
        });
        return {
          ok: true,
          session: {
            store,
            hydratedPayload: hydratedSuffix.payload,
            inputRequiresExpandedFutureHistory: hydratedSuffix.payload.input.some(requiresExpandedHistoryForFutureTurns),
            deferredHistory,
          },
        };
      }
    }
  }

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
  store.stageInputItems(originalPayload.input);

  return {
    ok: true,
    session: {
      store,
      hydratedPayload: hydrated.payload,
      inputRequiresExpandedFutureHistory: hydrated.payload.input.some(requiresExpandedHistoryForFutureTurns),
    },
  };
};

// Shared per-turn output item & snapshot committer used by both the HTTP
// session stream wrapper and the WebSocket session state machine. Complete
// output items become reusable at their first `output_item.done` frame; the
// response snapshot commits before the terminal frame (or on interrupt), while
// the responses upstream link commits only before `response.completed` on
// durable turns so an immediate follow-up `previous_response_id` observes it.
export const createOpenAIResponsesTurnCommitter = (options: {
  readonly store: OpenAIResponsesStatefulStore;
  readonly responseId: string;
  readonly gatewayRepo: GatewayServices['gatewayRepo'];
  readonly inputRequiresExpandedFutureHistory: boolean;
  readonly upstreamLinkTarget?: OpenAIResponsesUpstreamLinkTarget;
}) => {
  const { store, responseId, gatewayRepo, inputRequiresExpandedFutureHistory, upstreamLinkTarget } = options;
  const finalizedOutputIds = new Map<number, string>();
  let sawCompactionItem = false;
  let sawOutputExpandedHistoryRequirement = false;
  let committedTerminal = false;
  let lastUpstreamResponseId: string | undefined;
  let lastUpstreamStore: boolean | undefined;

  const orderedOutputIds = (): string[] =>
    [...finalizedOutputIds]
      .sort(([left], [right]) => left - right)
      .map(([, id]) => id);

  const observeResponseLifecycle = (response: OpenAIResponsesResultEx): void => {
    if (typeof response.id === 'string' && response.id.length > 0) {
      lastUpstreamResponseId = response.id;
    }
    if (typeof response.store === 'boolean') {
      lastUpstreamStore = response.store;
    }
  };

  return {
    writesState: store.writesState,
    observeResponseLifecycle,
    observeOutputItemAdded: (item: OpenAIResponsesOutputItemEx): void => {
      requireMessageId(item);
    },
    persistOutputItemDone: async (item: OpenAIResponsesOutputItemEx, outputIndex: number): Promise<void> => {
      requireMessageId(item);
      if (!store.writesState) return;
      if (isOpenAIResponsesCompactionItem(item)) sawCompactionItem = true;
      if (requiresExpandedHistoryForFutureTurns(item)) sawOutputExpandedHistoryRequirement = true;
      if (finalizedOutputIds.has(outputIndex)) return;
      const row = finalizedRowForItem(store.apiKeyId, item, store.polyHashKey);
      await store.persistOutputItem(row);
      finalizedOutputIds.set(outputIndex, row.id);
    },
    commitNormalTerminal: async (response: OpenAIResponsesResultEx, completed: boolean): Promise<void> => {
      observeResponseLifecycle(response);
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
      const { durable } = await store.commitSnapshot(responseId, sawCompactionItem ? 'replace' : 'append', orderedOutputIds());
      // Snapshots retaining dynamic tool declarations or collaboration-sensitive
      // calls require full history inspection on later turns, so omit direct
      // linking until a compaction replaces them.
      const snapshotRequiresExpandedHistory = sawCompactionItem
        ? sawOutputExpandedHistoryRequirement
        : (inputRequiresExpandedFutureHistory || sawOutputExpandedHistoryRequirement);
      if (
        durable
        && completed
        && !snapshotRequiresExpandedHistory
        && upstreamLinkTarget !== undefined
        && lastUpstreamStore !== false
        && lastUpstreamResponseId !== undefined
      ) {
        await gatewayRepo.openaiResponsesUpstreamLinks.insert({
          apiKeyId: store.apiKeyId,
          downstreamResponseId: responseId,
          upstreamId: upstreamLinkTarget.upstreamId,
          upstreamSessionKey: upstreamLinkTarget.upstreamSessionKey,
          upstreamModelId: upstreamLinkTarget.upstreamModelId,
          upstreamResponseId: lastUpstreamResponseId,
          expiresAt: computeUpstreamResponsesExpiresAt(Date.now(), upstreamLinkTarget.retentionSeconds),
        });
      }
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

// Single shared stream-event persistence and response-id stamping transition
// used by both HTTP (`wrapOpenAIResponsesSessionOutputStream`) and WebSocket
// (`deliverWebSocketTurnStream`).
export const applyOpenAIResponsesSessionEvent = async (
  rawEvent: OpenAIResponsesStreamEventEx,
  options: {
    readonly committer: OpenAIResponsesTurnCommitter;
    readonly responseId: string;
  },
): Promise<{
  readonly event: OpenAIResponsesStreamEventEx;
  readonly terminal: boolean;
}> => {
  const { committer, responseId } = options;
  const withResponseId = (response: OpenAIResponsesResultEx): OpenAIResponsesResultEx => ({
    ...response,
    id: responseId,
  });

  if (
    rawEvent.type === 'response.queued'
    || rawEvent.type === 'response.created'
    || rawEvent.type === 'response.in_progress'
  ) {
    committer.observeResponseLifecycle(rawEvent.response);
    return {
      event: { ...rawEvent, response: withResponseId(rawEvent.response) },
      terminal: false,
    };
  }

  if (rawEvent.type === 'response.output_item.added') {
    committer.observeOutputItemAdded(rawEvent.item);
    return { event: rawEvent, terminal: false };
  }

  if (rawEvent.type === 'response.output_item.done') {
    await committer.persistOutputItemDone(rawEvent.item, rawEvent.output_index);
    return { event: rawEvent, terminal: false };
  }

  if (rawEvent.type === 'response.completed' || rawEvent.type === 'response.incomplete') {
    await committer.commitNormalTerminal(rawEvent.response, rawEvent.type === 'response.completed');
    return {
      event: { ...rawEvent, response: withResponseId(rawEvent.response) },
      terminal: true,
    };
  }

  if (rawEvent.type === 'response.failed') {
    return {
      event: { ...rawEvent, response: withResponseId(rawEvent.response) },
      terminal: true,
    };
  }

  return { event: rawEvent, terminal: false };
};

export const wrapOpenAIResponsesSessionOutputStream = <S extends Pick<GatewayServices, 'gatewayRepo'>>(
  scope: StageScope<S>,
  source: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
  options: {
    readonly store: OpenAIResponsesStatefulStore;
    readonly responseId: string;
    readonly inputRequiresExpandedFutureHistory: boolean;
    readonly upstreamLinkTarget?: OpenAIResponsesUpstreamLinkTarget;
  },
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> => {
  const { store, responseId, inputRequiresExpandedFutureHistory, upstreamLinkTarget } = options;

  return createStream(scope, producer =>
    (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
      const reader = producer.open(source);
      const committer = createOpenAIResponsesTurnCommitter({
        store,
        responseId,
        gatewayRepo: producer.services.gatewayRepo,
        inputRequiresExpandedFutureHistory,
        ...(upstreamLinkTarget !== undefined ? { upstreamLinkTarget } : {}),
      });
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
          });
          if (applied.terminal) sawTerminal = true;
          yield ok(applied.event);
          // Keep draining `reader` past terminal frames to native `{ done: true }`
          // so target metering and performance settle cleanly before teardown.
        }
      } finally {
        reader.discard();
      }
    })(), { moveResources: [source] });
};
