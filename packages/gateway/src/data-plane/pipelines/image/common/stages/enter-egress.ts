import type { OpenAIImagesOperation } from './compute-usage.ts';
import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type GatewayAuth, type UsageEntry } from '../../../common/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export const createOpenAIImagesEnterEgressStage = <Op extends OpenAIImagesOperation>(name: string) =>
  gatewayOperationFacts<Op>().defineStage({
    name,
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        auth: required<GatewayAuth>(),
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
            usage: required<Deferred<readonly UsageEntry[]>>(),
          },
        },
      },
    },
    execute: async (facts, scope) => await scope.into.egress(facts),
  });
