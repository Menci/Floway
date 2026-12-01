import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts } from '../facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  upstreamOperationFacts,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamPlugin,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const providerTargetsForOperation = <Op extends UpstreamOperation>(
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
  op: Op,
): Readonly<Record<string, UpstreamPipeline<Op>>> => {
  const targets: Record<string, UpstreamPipeline<Op>> = {};
  for (const plugin of Object.values(plugins)) {
    if (plugin === undefined) continue;
    const pipeline = plugin.pipelines[op];
    if (pipeline !== undefined) {
      targets[plugin.kind] = pipeline;
    }
  }
  return targets;
};

export interface ProviderDispatchStageOptions {
  readonly name?: string;
}

export const createProviderDispatchStage = <Op extends UpstreamOperation>(
  options?: ProviderDispatchStageOptions,
) => gatewayOperationFacts<Op>().defineStage({
  name: options?.name ?? 'provider-dispatch',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<Op>>(),
    },
  },
  into: {
    target: upstreamOperationFacts<Op>(),
    request: {
      provides: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
      },
      consumes: ['candidate'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
        usageModelKey: optional<string>(),
      },
    },
  },
  // Include optional usageModelKey on the in-place return arm so empty `{}`
  // plugin target maps derive the exact same exit shape as populated maps.
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<Op>>(),
      usageModelKey: optional<string>(),
    },
  },
  execute: async (facts, scope) => {
    const target = scope.into[facts.candidate.upstream.kind];
    if (target === undefined) {
      const outcome: UpstreamOutcome<Op> = {
        kind: 'error',
        error: {
          source: 'local',
          status: 400,
          body: {
            error: {
              type: 'invalid_request_error',
              message: `Upstream '${facts.candidate.upstream.name}' (${facts.candidate.upstream.kind}) does not support this operation.`,
            },
          },
        },
      };
      return {
        http: null,
        outcome,
      };
    }

    const { candidate, ...forward } = facts;
    return await target({
      ...forward,
      upstream: candidate.upstream,
      model: candidate.model,
    });
  },
});
