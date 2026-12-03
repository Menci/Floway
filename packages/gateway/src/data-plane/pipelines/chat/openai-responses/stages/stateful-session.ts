import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { SelectedCandidate, UsageEntry } from '../../../common/facts.ts';
import { recordUsageEntry, telemetryModelIdentity } from '../../../common/lib/usage-normalization.ts';
import type { GatewayServices, OpenAIResponsesStatefulStore } from '../../../common/services.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import {
  noViableCandidateFailure,
  openaiResponsesServeFailureError,
} from '../../common/lib/protocol-errors.ts';
import {
  affinityIdentityForCandidate,
  selectAffinityCandidates,
} from '../../common/lib/round-trip.ts';
import {
  analyzeOpenAIResponsesAffinity,
  wrapOpenAIResponsesAffinityEgress,
} from '../lib/affinity.ts';
import { createOpenAIResponsesResponseId } from '../lib/items.ts';
import { openaiResponsesTarget } from '../lib/request-shaping.ts';
import {
  serializeOpenAIResponsesEventStream,
  shouldSerializeStreamItems,
} from '../lib/serialize-stream.ts';
import {
  createOpenAIResponsesHttpStore,
  expandPreviousResponseId,
  hydrateOpenAIResponsesPayload,
  previousResponseNotFoundProtocolError,
  syntheticOpenAIResponsesEventsFromResult,
  wrapOpenAIResponsesClientOutput,
} from '../lib/stateful-store.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  optional,
  required,
  type Deferred,
  type ProducerScope,
} from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

interface StatefulSessionForwardFacts {
  readonly requestedModel: string;
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly candidates: readonly ModelCandidate[];
  readonly sawModel: boolean;
}

interface StatefulSessionChildAnswer {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponses'>;
  readonly selectedCandidate?: SelectedCandidate;
  readonly usage?: Deferred<readonly UsageEntry[]>;
}

const executeStatefulSession = async <TForward extends StatefulSessionForwardFacts, TAnswer extends StatefulSessionChildAnswer>(
  args: {
    readonly startedAt: number;
    readonly wsResponseId: string | undefined;
    readonly forward: TForward;
    readonly next: (facts: TForward) => Promise<TAnswer>;
    readonly scope: ProducerScope<GatewayServices>;
  },
): Promise<TAnswer | StatefulSessionChildAnswer> => {
  const { startedAt, wsResponseId, forward, next, scope } = args;
  const wsSession = scope.services.wsSession;
  if (wsResponseId !== undefined && wsSession === undefined) {
    throw new Error('OpenAI Responses WebSocket turn requires services.wsSession');
  }

  const { apiKey } = scope.services.auth;
  const storeOption = forward.payload.store ?? undefined;
  const store: OpenAIResponsesStatefulStore = wsSession !== undefined
    ? wsSession.createStore(apiKey, startedAt, storeOption)
    : createOpenAIResponsesHttpStore(
        scope.services.gatewayRepo,
        apiKey,
        startedAt,
        storeOption,
      );

  const expanded = await expandPreviousResponseId(forward.payload, store);
  if (!expanded.ok) {
    return {
      http: null,
      outcome: {
        kind: 'error',
        error: previousResponseNotFoundProtocolError(expanded.previousResponseId),
      },
    };
  }

  const viable = forward.candidates.filter(candidate => openaiResponsesTarget.canServe(candidate.model.endpoints));

  await store.loadInputItems(expanded.payload.input, forward.payload.input);
  const hydrated = hydrateOpenAIResponsesPayload(expanded.payload, store);
  if (!hydrated.ok) {
    return {
      http: null,
      outcome: {
        kind: 'error',
        error: openaiResponsesServeFailureError({ kind: 'item-not-found', itemId: hydrated.itemId }),
      },
    };
  }

  const affinity = await analyzeOpenAIResponsesAffinity(hydrated.payload, scope.services.affinityCodec);
  const selection = selectAffinityCandidates(viable, affinity);
  if ('kind' in selection) {
    return {
      http: null,
      outcome: {
        kind: 'error',
        error: openaiResponsesServeFailureError(selection),
      },
    };
  }
  if (selection.candidates.length === 0) {
    return {
      http: null,
      outcome: {
        kind: 'error',
        error: openaiResponsesServeFailureError(
          noViableCandidateFailure(forward.sawModel, forward.requestedModel),
        ),
      },
    };
  }

  await store.stageInputItems(forward.payload.input);

  const responseId = wsResponseId ?? createOpenAIResponsesResponseId();

  // WebSocket prewarm (`generate: false`) is connection setup rather than
  // inference: commit a snapshot of staged input and emit a synthetic
  // completed response with zero usage without dialing an upstream.
  if (wsResponseId !== undefined && hydrated.payload.generate === false) {
    const winner = selection.candidates[0]!;
    const modelIdentity = telemetryModelIdentity(winner, winner.model.id);
    const zeroEntry: UsageEntry = {
      modelIdentity,
      billableUsage: { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0 },
    };
    const warmupResult: OpenAIResponsesResultEx = {
      id: responseId,
      object: 'response',
      model: hydrated.payload.model,
      status: 'completed',
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    };

    scope.detach(async worker => {
      await recordUsageEntry(worker.services.gatewayRepo, worker.services.auth.apiKey.id, zeroEntry);
    });

    const selectedCandidate: SelectedCandidate = {
      upstream: winner.upstream,
      model: winner.model,
      targetApi: openaiResponsesTarget.pick(winner.model.endpoints),
      ...(winner.rules !== undefined ? { rules: winner.rules } : {}),
    };

    const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>(async function* (producer) {
      const withAffinity = wrapOpenAIResponsesAffinityEgress(
        syntheticOpenAIResponsesEventsFromResult(warmupResult),
        {
          codec: producer.services.affinityCodec,
          affinity: affinityIdentityForCandidate(selectedCandidate),
        },
      );
      yield* wrapOpenAIResponsesClientOutput(withAffinity, {
        store,
        responseId,
      });
    });

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [zeroEntry]);
    return {
      http: null,
      outcome: { kind: 'stream', stream },
      selectedCandidate,
      usage,
    };
  }

  const back = await next({
    ...forward,
    payload: hydrated.payload,
    candidates: selection.candidates,
  });
  if (back.outcome.kind !== 'stream') return back;

  const selected = back.selectedCandidate;
  const enabledFlags = selected?.model.enabledFlags ?? [];
  const serializeEnabled = shouldSerializeStreamItems(enabledFlags);

  const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
    const cursor = producer.read(inner);
    try {
      const serialized = serializeEnabled ? serializeOpenAIResponsesEventStream(cursor) : cursor;
      const withAffinity = selected !== undefined
        ? wrapOpenAIResponsesAffinityEgress(serialized, {
            codec: producer.services.affinityCodec,
            affinity: affinityIdentityForCandidate(selected),
          })
        : serialized;
      yield* wrapOpenAIResponsesClientOutput(withAffinity, { store, responseId });
    } finally {
      cursor.discard();
    }
  });

  return {
    ...back,
    outcome: { kind: 'stream', stream },
  };
};

const responseContract = {
  needs: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    selectedCandidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<readonly UsageEntry[]>>(),
  },
  provides: {
    outcome: required<UpstreamOutcome<'openaiResponses'>>(),
  },
} as const;

const returnContract = {
  provides: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    selectedCandidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<readonly UsageEntry[]>>(),
  },
} as const;

export const openAIResponsesHttpStatefulSessionStage = chatOperationFacts('openaiResponses').defineStage({
  name: 'openai-responses:stateful-session',
  through: {
    request: {
      needs: {
        'serve.startedAt': required<number>(),
        requestedModel: required<string>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
        sawModel: required<boolean>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
      },
      consumes: ['serve.startedAt'],
    },
    response: responseContract,
  },
  return: returnContract,
  execute: async (facts, scope) => {
    const { 'serve.startedAt': startedAt, ...forward } = facts;
    return await executeStatefulSession({
      startedAt,
      wsResponseId: undefined,
      forward,
      next: nextFacts => scope.next(nextFacts),
      scope,
    });
  },
});

export const openAIResponsesWebSocketStatefulSessionStage = chatOperationFacts('openaiResponses').defineStage({
  name: 'openai-responses:stateful-session',
  through: {
    request: {
      needs: {
        'serve.startedAt': required<number>(),
        requestedModel: required<string>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
        sawModel: required<boolean>(),
        'ws.responseId': required<string>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
      },
      consumes: ['serve.startedAt', 'ws.responseId'],
    },
    response: responseContract,
  },
  return: returnContract,
  execute: async (facts, scope) => {
    const {
      'serve.startedAt': startedAt,
      'ws.responseId': wsResponseId,
      ...forward
    } = facts;
    return await executeStatefulSession({
      startedAt,
      wsResponseId,
      forward,
      next: nextFacts => scope.next(nextFacts),
      scope,
    });
  },
});
