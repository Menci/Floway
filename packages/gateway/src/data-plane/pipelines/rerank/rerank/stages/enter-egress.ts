import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { UsageEntry } from '../../../common/facts.ts';
import { rerankFacts } from '../lib/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type {
  CanonicalRerankRequest,
  CanonicalRerankResponse,
} from '@floway-dev/protocols/rerank';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const rerankEnterEgressStage = rerankFacts.defineStage({
  name: 'enter-egress:rerank',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalRerankRequest>(),
    },
  },
  into: {
    egress: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'rerank'>>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
          decodedRerank: optional<CanonicalRerankResponse>(),
        },
      },
    },
  },
  execute: async (facts, scope) => await scope.into.egress(facts),
});
