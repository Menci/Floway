import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { analyzeOpenAIResponsesAffinity } from '../lib/affinity.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const enterOpenAIResponsesBodyStage = chatOperationFacts<'openaiResponses'>().defineStage({
  name: 'openai-responses:enter-body',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  into: {
    body: {
      target: chatOperationFacts<'openaiResponses'>(),
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload>(),
          targetApi: optional<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
  },
  execute: async (facts, scope) => {
    const affinity = await analyzeOpenAIResponsesAffinity(facts.payload, scope.services.affinityCodec);
    const evaluation = affinity.evaluateCandidate(facts.candidate);
    if (evaluation.kind !== 'accepted') {
      throw new Error('Affinity payload requested for a candidate rejected by affinity analysis');
    }
    return await scope.into.body({
      ...facts,
      payload: evaluation.materialize(),
    });
  },
});
