import type { StoredOpenAIResponsesItem } from '../../../../../repo/types.ts';
import type { GatewayServices } from '../../../common/facts.ts';
import {
  openaiResponsesCompactSpace,
  openaiResponsesHttpSpace,
  openaiResponsesWebSocketSpace,
} from '../facts.ts';
import {
  createOpenAIResponsesResponseId,
  hashOpenAIResponsesItem,
  openaiResponsesItemId,
} from '../lib/items.ts';
import { completeOpenAIResponsesEventResource } from '../lib/response-resource.ts';
import {
  createOpenAIResponsesHttpStore,
  expandPreviousResponseId,
  getOpenAIResponsesWsSession,
  hydrateOpenAIResponsesPayload,
  itemNotFoundProtocolError,
  previousResponseNotFoundProtocolError,
  type OpenAIResponsesStatefulStore,
  type OpenAIResponsesWsSession,
} from '../lib/session-store.ts';
import {
  ok,
  optional,
  required,
  type ManagedStream,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIResponsesCompactionItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolError, StreamWrapperScope, UpstreamStreamError } from '@floway-dev/upstream';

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

interface PreparedSessionInput<TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input' | 'previous_response_id' | 'store'>> {
  readonly store: OpenAIResponsesStatefulStore;
  readonly wsSession: OpenAIResponsesWsSession | undefined;
  readonly hydratedPayload: TPayload;
}

const prepareSessionInput = async <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input' | 'previous_response_id' | 'store'>,
>(
  originalPayload: TPayload,
  services: GatewayServices,
  wsSessionId: string | undefined,
): Promise<
  | { readonly ok: true; readonly prepared: PreparedSessionInput<TPayload> }
  | { readonly ok: false; readonly error: ProtocolError }
> => {
  const wsSession = wsSessionId === undefined ? undefined : getOpenAIResponsesWsSession(wsSessionId);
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
    return { ok: false, error: previousResponseNotFoundProtocolError(expanded.previousResponseId) };
  }

  await store.loadInputItems(expanded.payload.input, originalPayload.input);
  const hydrated = hydrateOpenAIResponsesPayload(expanded.payload, store);
  if (!hydrated.ok) {
    services.dump?.error('gateway');
    return { ok: false, error: itemNotFoundProtocolError(hydrated.itemId) };
  }

  // Stage user-supplied items from the original payload (not the expanded
  // `item_reference` prefix) so the next snapshot appends only new user items.
  await store.stageInputItems(originalPayload.input);

  return {
    ok: true,
    prepared: {
      store,
      wsSession,
      hydratedPayload: hydrated.payload,
    },
  };
};

// Complete output items become reusable at their first `output_item.done` frame,
// so each row commits before that frame is yielded. The response snapshot commits
// separately before a successful terminal frame so an immediate follow-up turn
// referencing `previous_response_id` always observes the committed snapshot.
export const wrapOpenAIResponsesSessionOutputStream = (
  scope: StreamWrapperScope,
  source: ManagedStream<OpenAIResponsesStreamEventEx, UpstreamStreamError>,
  options: {
    readonly store: OpenAIResponsesStatefulStore;
    readonly wsSession: OpenAIResponsesWsSession | undefined;
    readonly responseId: string;
    readonly originalRequest: CanonicalOpenAIResponsesPayload;
    readonly createdAt: number;
  },
): ManagedStream<OpenAIResponsesStreamEventEx, UpstreamStreamError> => {
  const { store, wsSession, responseId, originalRequest, createdAt } = options;
  const resourceSources = {
    request: originalRequest,
    createdAt,
    stored: store.writesState,
  };

  return scope.wrapStream(source, cursor =>
    (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
      const finalizedOutputIds = new Map<number, string>();
      let sawCompactionItem = false;
      let committedTerminal = false;
      let sawTerminal = false;

      const orderedOutputIds = (): string[] =>
        [...finalizedOutputIds]
          .sort(([left], [right]) => left - right)
          .map(([, id]) => id);

      if (wsSession !== undefined && store.writesState) {
        wsSession.registerTurnCommit(responseId, async () => {
          if (committedTerminal) return;
          committedTerminal = true;
          await store.commitSnapshot(responseId, sawCompactionItem ? 'replace' : 'append', orderedOutputIds());
        });
      }

      const persistFinalizedItem = async (
        item: OpenAIResponsesOutputItemEx,
        outputIndex: number,
      ): Promise<void> => {
        if (finalizedOutputIds.has(outputIndex)) return;
        const row = await finalizedRowForItem(store.apiKeyId, item);
        await store.persistOutputItem(row);
        finalizedOutputIds.set(outputIndex, row.id);
      };

      const withResponseId = (response: OpenAIResponsesResultEx): OpenAIResponsesResultEx => ({
        ...response,
        id: responseId,
      });

      const emitCompletedResource = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx =>
        completeOpenAIResponsesEventResource(event, resourceSources) as OpenAIResponsesStreamEventEx;

      try {
        for await (const item of cursor) {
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
            requireMessageId(event.item);
            yield item;
            continue;
          }

          if (event.type === 'response.output_item.done') {
            requireMessageId(event.item);
            if (store.writesState) {
              if (isOpenAIResponsesCompactionItem(event.item)) sawCompactionItem = true;
              await persistFinalizedItem(event.item, event.output_index);
            }
            yield item;
            continue;
          }

          if (event.type === 'response.completed' || event.type === 'response.incomplete') {
            event.response.output.forEach(requireMessageId);
            if (store.writesState && !committedTerminal) {
              const finalizedIds = new Set(finalizedOutputIds.values());
              event.response.output.forEach((outputItem, outputIndex) => {
                const id = openaiResponsesItemId(outputItem);
                if ((id === null || !finalizedIds.has(id)) && !finalizedOutputIds.has(outputIndex)) {
                  throw new TypeError(
                    `OpenAI Responses terminal output_index ${outputIndex} arrived before output_item.done`,
                  );
                }
              });
              committedTerminal = true;
              await store.commitSnapshot(responseId, sawCompactionItem ? 'replace' : 'append', orderedOutputIds());
              wsSession?.clearTurnCommit(responseId);
            }
            sawTerminal = true;
            yield ok(emitCompletedResource({ ...event, response: withResponseId(event.response) }));
            // Keep draining `cursor` to native `{ done: true }` so egress metering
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
        cursor.discard();
      }
    })());
};

const persistCompactionOutput = async (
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

// Consolidated stateful session stages sharing one input-preparation and
// output-persistence implementation across HTTP generate, HTTP compact, and
// WebSocket turns.
export const openaiResponsesHttpSessionStage = openaiResponsesHttpSpace.defineStage({
  name: 'openai-responses:session',
  through: {
    request: {
      needs: {
        payload: required,
        delivery: required,
      },
      provides: {
        payload: required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const originalPayload = facts.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, undefined);
    if (!prepared.ok) {
      return {
        http: null,
        outcome: { kind: 'error', error: prepared.error },
      };
    }

    const answer = await scope.next({
      ...facts,
      payload: prepared.prepared.hydratedPayload,
    });
    if (answer.outcome.kind !== 'stream') return answer;

    return {
      ...answer,
      outcome: {
        kind: 'stream',
        stream: wrapOpenAIResponsesSessionOutputStream(scope, answer.outcome.stream, {
          store: prepared.prepared.store,
          wsSession: undefined,
          responseId: createOpenAIResponsesResponseId(),
          originalRequest: originalPayload,
          createdAt: facts.delivery.createdAt,
        }),
      },
    };
  },
});

export const openaiResponsesCompactSessionStage = openaiResponsesCompactSpace.defineStage({
  name: 'openai-responses:compact:session',
  through: {
    request: {
      needs: {
        payload: required,
      },
      provides: {
        payload: required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const originalPayload = facts.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, undefined);
    if (!prepared.ok) {
      return {
        http: null,
        outcome: { kind: 'error', error: prepared.error },
      };
    }

    const answer = await scope.next({
      ...facts,
      payload: prepared.prepared.hydratedPayload,
    });
    if (answer.outcome.kind !== 'result') return answer;

    const persisted = await persistCompactionOutput(
      prepared.prepared.store,
      answer.outcome.value,
      createOpenAIResponsesResponseId(),
    );
    return {
      ...answer,
      outcome: { kind: 'result', value: persisted },
    };
  },
});

export const openaiResponsesWebSocketSessionStage = openaiResponsesWebSocketSpace.defineStage({
  name: 'openai-responses:ws-session',
  through: {
    request: {
      needs: {
        payload: required,
        delivery: required,
        'ws.responseId': optional,
        'ws.sessionId': optional,
      },
      provides: {
        payload: required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const originalPayload = facts.payload;
    const prepared = await prepareSessionInput(originalPayload, scope.services, facts['ws.sessionId']);
    if (!prepared.ok) {
      return {
        http: null,
        outcome: { kind: 'error', error: prepared.error },
      };
    }

    const answer = await scope.next({
      ...facts,
      payload: prepared.prepared.hydratedPayload,
    });
    if (answer.outcome.kind !== 'stream') return answer;

    return {
      ...answer,
      outcome: {
        kind: 'stream',
        stream: wrapOpenAIResponsesSessionOutputStream(scope, answer.outcome.stream, {
          store: prepared.prepared.store,
          wsSession: prepared.prepared.wsSession,
          responseId: facts['ws.responseId'] ?? createOpenAIResponsesResponseId(),
          originalRequest: originalPayload,
          createdAt: facts.delivery.createdAt,
        }),
      },
    };
  },
});
