import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type GatewayAuth, type UsageEntry } from '../../../common/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred } from '@floway-dev/pipeline';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const openaiEmbeddingsEnterEgressStage = gatewayOperationFacts<'openaiEmbeddings'>().defineStage({
  name: 'openai-embeddings:enter-egress',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      candidate: required<ModelCandidate>(),
      payload: required<OpenAIEmbeddingsPayload>(),
    },
  },
  into: {
    egress: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          usage: required<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
  },
  execute: async (facts, scope) => await scope.into.egress(facts),
});
