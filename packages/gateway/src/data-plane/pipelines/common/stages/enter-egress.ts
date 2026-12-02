import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type {
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamPayload,
} from '@floway-dev/upstream';

export const createEnterEgressStage = <Op extends UpstreamOperation>(name: string) =>
  gatewayOperationFacts<Op>().defineStage({
    name,
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<Op>>(),
      },
    },
    into: {
      egress: {
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<Op>>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
      },
    },
    execute: async (facts, scope) => await scope.into.egress(facts),
  });
