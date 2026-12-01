import { measureDecisionResult } from './lib/usage.ts';
import { normalizeDecisionResponse } from './stages/normalize-response.ts';
import { createParseDecisionStage } from './stages/parse.ts';
import {
  gatewayFactsFor,
  type GatewayHttpRequestFacts,
  type HttpResponseExit,
  type SelectedCandidate,
  type UsageObservation,
} from '../../common/facts.ts';
import { allowsBody, encodedHttpResponse, jsonHttpResponse, localHttpHead, openaiErrorPayload } from '../../common/lib/errors.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createEncodeJsonStage } from '../../common/stages/encode-json.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { storeUsage } from '../../common/stages/store-usage.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import { renderDecisionResponse } from '@floway-dev/protocols/decision';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = gatewayFactsFor<'decision'>();

export const createDecisionHttpPipeline = (
  plugins: readonly UpstreamPlugin[],
  dialect: DecisionProtocol,
): Pipeline<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices> => {
  const targets = operationTargetsFor(plugins, 'decision');
  const entry = {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
  };
  const exit = {
    http: required<HttpResponseFact | null>(),
    usage: optional<Deferred<UsageObservation>>(),
    candidate: optional<SelectedCandidate>(),
  };
  const stages = [
    createParseDecisionStage(dialect),
    createEncodeJsonStage<'decision'>({
      name: `decision.${dialect}.encode`,
      encodeResult: (result, head) => {
        if (result instanceof Uint8Array) {
          const contentType = getHeader(head.headers, 'content-type') === undefined ? 'application/json' : undefined;
          return encodedHttpResponse(head, allowsBody(head.status) ? result : null, contentType);
        }
        return jsonHttpResponse(head, renderDecisionResponse(dialect, result));
      },
    }),
    createDiscoverCandidatesStage<'decision'>({
      name: `decision.${dialect}.discover-candidates`,
      kind: 'decision',
      supports: ({ upstream, model }) =>
        Object.hasOwn(targets, upstream.kind)
        && model.endpoints.decision !== undefined
        && model.decisionTarget !== undefined,
      onEmpty: ({ requestedModel, exists }) => ({
        http: localHttpHead(exists ? 400 : 404),
        outcome: {
          kind: 'error',
          source: 'local',
          error: openaiErrorPayload(
            exists
              ? `Model ${requestedModel} does not support decision.`
              : `Model ${requestedModel} is not available on any configured upstream.`,
          ),
        },
      }),
    }),
    createFailoverStage<'decision'>({ name: `decision.${dialect}.failover` }),
    createMeasurePerformanceStage<'decision'>({
      name: `decision.${dialect}.measure-performance`,
      operation: 'decision',
    }),
    normalizeDecisionResponse,
    storeUsage,
    createComputeUsageStage<'decision'>({
      name: `decision.${dialect}.compute-usage`,
      result: measureDecisionResult,
    }),
  ] as const;
  return Object.keys(targets).length > 0
    ? compose(`decision.${dialect}.http`, {
        entry,
        exit,
        stages,
        ending: createDispatchProviderStage('decision'),
        targets,
      })
    : compose(`decision.${dialect}.http`, {
        entry,
        exit,
        stages,
        ending: createUnsupportedProviderStage('decision'),
      });
};
