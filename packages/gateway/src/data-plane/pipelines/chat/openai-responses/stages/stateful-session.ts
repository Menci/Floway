import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { recordUsageEntry, telemetryModelIdentity } from '../../../common/lib/usage.ts';
import {
  chatOperationFacts,
  type OpenAIResponsesWsSession,
} from '../../common/facts.ts';
import {
  affinityIdentityForCandidate,
  selectAffinityCandidates,
} from '../../common/lib/affinity.ts';
import {
  noViableCandidateFailure,
  openaiResponsesServeFailureError,
} from '../../common/lib/protocol-errors.ts';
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
  type OpenAIResponsesStatefulStore,
} from '../lib/stateful-store.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const openAIResponsesStatefulSessionStage = chatOperationFacts<'openaiResponses'>().defineStage({
  name: 'openai-responses:stateful-session',
  through: {
    request: {
      needs: {
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
        sawModel: required<boolean>(),
        'ws.session': optional<OpenAIResponsesWsSession>(),
        'ws.responseId': optional<string>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
      },
      consumes: ['serve.startedAt', 'ws.session', 'ws.responseId'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
  },
  execute: async (facts, scope) => {
    const {
      'serve.startedAt': startedAt,
      'ws.session': wsSession,
      'ws.responseId': wsResponseId,
      ...forward
    } = facts;
    const storeOption = facts.payload.store ?? undefined;
    const store: OpenAIResponsesStatefulStore = wsSession !== undefined
      ? (wsSession.createStore(facts.auth.apiKey, startedAt, storeOption) as OpenAIResponsesStatefulStore)
      : createOpenAIResponsesHttpStore(
          scope.services.gatewayRepo,
          facts.auth.apiKey,
          startedAt,
          storeOption,
        );

    const expanded = await expandPreviousResponseId(facts.payload, store);
    if (!expanded.ok) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: previousResponseNotFoundProtocolError(expanded.previousResponseId),
        },
      };
    }

    const viable = facts.candidates.filter(candidate => openaiResponsesTarget.canServe(candidate.model.endpoints));

    await store.loadInputItems(expanded.payload.input, facts.payload.input);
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
            noViableCandidateFailure(facts.sawModel, facts.requestedModel),
          ),
        },
      };
    }

    await store.stageInputItems(facts.payload.input);

    const responseId = wsResponseId ?? createOpenAIResponsesResponseId();

    // WebSocket prewarm (`generate: false`) is connection setup rather than
    // inference: commit a snapshot of staged input and emit a synthetic
    // completed response with zero usage without dialing an upstream.
    if (wsSession !== undefined && hydrated.payload.generate === false) {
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
        await recordUsageEntry(worker.services.gatewayRepo, facts.auth.apiKey.id, zeroEntry);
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

    const back = await scope.next({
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
  },
});
