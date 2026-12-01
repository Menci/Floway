import type { ModelCandidate } from '../../../../models/resolution.ts';
import { alphaSearchOperationFacts } from '../lib/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const alphaSearchEnterEgressStage = alphaSearchOperationFacts.defineStage({
  name: 'alpha-search:enter-egress',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<JsonObject>(),
    },
  },
  into: {
    egress: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'alphaSearch'>>(),
        },
      },
    },
  },
  execute: async (facts, scope) => await scope.into.egress(facts),
});
