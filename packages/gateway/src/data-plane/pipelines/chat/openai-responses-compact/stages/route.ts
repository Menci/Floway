import type { UsageObservation } from '../../../common/facts.ts';
import { chatBodyEntrySlots, chatBodyExitSlots, chatFactsFor } from '../../common/facts.ts';
import {
  collectOpenAIResponsesCompactionTurn,
  createCompactionTurnTracker,
  decryptOpenAIResponsesCompaction,
  simulateOpenAIResponsesCompaction,
} from '../../openai-responses/lib/compaction.ts';
import {
  compactGenerationPayload,
  openaiResponsesCompactSpace,
} from '../lib/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type {
  ChatTargetApi,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPlugin,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const responsesSpace = chatFactsFor<'openaiResponses'>();

const compactEgressEntrySlots = {
  'http.headers': required<HttpHeaders>(),
  upstream: required<UpstreamSnapshot>(),
  model: required<UpstreamModelSnapshot>(),
  aliasRules: optional<AliasRules>(),
  payload: required<CanonicalOpenAIResponsesCompactPayload>(),
};

const compactEgressExitSlots = {
  http: required<HttpResponseFact | null>(),
  outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
  usage: optional<Deferred<UsageObservation>>(),
};

const attemptRequestSlots = {
  ...compactEgressEntrySlots,
  target: required<ChatTargetApi>(),
};

export const createRouteOpenAIResponsesCompactStage = (
  plugins: readonly UpstreamPlugin[],
) => {
  const nativeCompactKinds = new Set(
    plugins
      .filter(plugin => plugin.pipelines.openaiResponsesCompact !== undefined)
      .map(plugin => plugin.kind),
  );

  return openaiResponsesCompactSpace.defineStage({
    name: 'openaiResponsesCompact.route',
    request: { needs: attemptRequestSlots },
    into: {
      compact: {
        request: {
          needs: compactEgressEntrySlots,
          provides: {
            payload: required<CanonicalOpenAIResponsesCompactPayload>(),
          },
          consumes: [],
        },
        response: {
          needs: compactEgressExitSlots,
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
            usage: optional<Deferred<UsageObservation>>(),
          },
          consumes: [],
        },
      },
      generate: {
        target: responsesSpace,
        request: {
          needs: attemptRequestSlots,
          provides: {
            ...chatBodyEntrySlots<'openaiResponses'>(),
          },
          consumes: [],
        },
        response: {
          needs: chatBodyExitSlots<'openaiResponses'>(),
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
            usage: optional<Deferred<UsageObservation>>(),
          },
          consumes: [],
        },
      },
    },
    async execute(facts, scope) {
      const tracker = createCompactionTurnTracker(scope);
      const generate = async (input: CanonicalOpenAIResponsesPayload) => {
        const call = scope.into.generate({
          ...facts,
          payload: input,
        });
        return await collectOpenAIResponsesCompactionTurn(call, await call, scope);
      };

      const useNative =
        facts.target === 'openaiResponses'
        && facts.model.endpoints.openaiResponses !== undefined
        && nativeCompactKinds.has(facts.upstream.kind)
        && !facts.model.enabledFlags.includes('openai-responses-compact-shim');

      if (!useNative) {
        const summaryRequest = compactGenerationPayload({ ...facts.payload, model: facts.model.id });
        const { turn, usage } = await simulateOpenAIResponsesCompaction(
          summaryRequest,
          generate,
          tracker,
          () => scope.log.warn('Floway: OpenAI Responses compact shim returned no assistant text, retrying with the legacy summarizer'),
        );
        return {
          ...turn.answer,
          http: turn.http,
          outcome: turn.outcome,
          ...(usage === undefined ? {} : { usage }),
        };
      }

      const call = scope.into.compact({
        ...facts,
        payload: { ...facts.payload, model: facts.model.id },
      });
      const answer = await call;
      if (answer.outcome.kind === 'error' || !facts.model.enabledFlags.includes('openai-responses-compact-decrypt')) {
        return answer;
      }

      const decrypted = await decryptOpenAIResponsesCompaction(
        { call, answer, http: answer.http, outcome: answer.outcome },
        facts.model.id,
        generate,
        tracker,
      );
      return {
        ...decrypted.turn.answer,
        http: decrypted.turn.http,
        outcome: decrypted.turn.outcome,
        ...(decrypted.usage === undefined ? {} : { usage: decrypted.usage }),
      };
    },
  });
};
