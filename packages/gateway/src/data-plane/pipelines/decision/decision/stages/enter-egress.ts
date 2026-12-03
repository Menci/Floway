import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { UsageEntry } from '../../../common/facts.ts';
import { decisionFacts } from '../lib/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type {
  CanonicalDecisionRequest,
  CanonicalDecisionResponse,
} from '@floway-dev/protocols/decision';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const decisionEnterEgressStage = decisionFacts.defineStage({
  name: 'enter-egress:decision',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalDecisionRequest>(),
    },
  },
  into: {
    egress: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'decision'>>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
          decodedDecision: optional<CanonicalDecisionResponse>(),
        },
      },
    },
  },
  execute: async (facts, scope) => await scope.into.egress(facts),
});
