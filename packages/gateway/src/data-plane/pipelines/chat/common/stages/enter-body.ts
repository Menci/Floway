import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { SelectedCandidate, UsageEntry } from '../../../common/facts.ts';
import type { GatewayServices } from '../../../common/services.ts';
import {
  chatOperationFacts,
  type ChatOperation,
} from '../facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import {
  optional,
  required,
  type Deferred,
  type ProducerScope,
} from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export interface EnterBodyStageOptions<Op extends ChatOperation> {
  readonly name: string;
  readonly op: Op;
  readonly preparePayload?: (
    payload: UpstreamPayload<Op>,
    candidate: ModelCandidate,
    scope: ProducerScope<GatewayServices>,
  ) => Promise<UpstreamPayload<Op>> | UpstreamPayload<Op>;
}

export const createEnterBodyStage = <Op extends ChatOperation>(
  options: EnterBodyStageOptions<Op>,
) => {
  const space = chatOperationFacts(options.op);
  return space.defineStage({
    name: options.name,
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        requestedModel: required<string>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<Op>>(),
      },
    },
    into: {
      body: {
        target: space,
        request: {
          provides: {
            payload: required<UpstreamPayload<Op>>(),
          },
        },
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<Op>>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
      },
    },
    execute: async (facts, scope) => {
      const payload = options.preparePayload === undefined
        ? facts.payload
        : await options.preparePayload(facts.payload, facts.candidate, scope);
      return await scope.into.body({
        ...facts,
        payload,
      });
    },
  });
};
