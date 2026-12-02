import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  GatewayAuth,
  SelectedCandidate,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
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
} from '../../openai-responses/lib/affinity.ts';
import { collectOpenAIResponsesEventStream } from '../../openai-responses/lib/compact-shim.ts';
import { createOpenAIResponsesResponseId } from '../../openai-responses/lib/items.ts';
import { openaiResponsesTarget } from '../../openai-responses/lib/request-shaping.ts';
import {
  createOpenAIResponsesHttpStore,
  expandPreviousResponseId,
  hydrateOpenAIResponsesPayload,
  previousResponseNotFoundProtocolError,
  syntheticOpenAIResponsesEventsFromCompaction,
  wrapOpenAIResponsesClientOutput,
} from '../../openai-responses/lib/stateful-store.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const openAIResponsesCompactStatefulSessionStage = chatOperationFacts<'openaiResponsesCompact'>().defineStage({
  name: 'openai-responses-compact:stateful-session',
  through: {
    request: {
      needs: {
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
        requestedModel: required<string>(),
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
        sawModel: required<boolean>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
      },
      consumes: ['serve.startedAt'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
    },
  },
  execute: async (facts, scope) => {
    const { 'serve.startedAt': startedAt, ...forward } = facts;
    const store = createOpenAIResponsesHttpStore(
      scope.services.gatewayRepo,
      facts.auth.apiKey,
      startedAt,
      facts.payload.store ?? undefined,
    );

    const expanded = await expandPreviousResponseId(facts.payload as CanonicalOpenAIResponsesPayload, store);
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
    const ordered = selectAffinityCandidates(viable, affinity);
    if ('kind' in ordered) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: openaiResponsesServeFailureError(ordered),
        },
      };
    }
    if (ordered.candidates.length === 0) {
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

    const back = await scope.next({
      ...forward,
      payload: hydrated.payload,
      candidates: ordered.candidates,
    });
    if (back.outcome.kind !== 'result') return back;

    const responseId = createOpenAIResponsesResponseId();
    const selected = back.selectedCandidate;
    const rawEvents = syntheticOpenAIResponsesEventsFromCompaction(back.outcome.value);
    const withAffinity = selected !== undefined
      ? wrapOpenAIResponsesAffinityEgress(rawEvents, {
          codec: scope.services.affinityCodec,
          affinity: affinityIdentityForCandidate(selected),
        })
      : rawEvents;
    const persistedEvents = wrapOpenAIResponsesClientOutput(withAffinity, { store, responseId });
    const collected = await collectOpenAIResponsesEventStream(persistedEvents);
    if (!collected.ok) {
      const err = collected.error;
      throw err.kind === 'transport' ? new Error(err.message, { cause: err.cause }) : err.cause;
    }

    return {
      ...back,
      outcome: {
        kind: 'result',
        value: collected.response,
      },
    };
  },
});
