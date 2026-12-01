import { measureRerankResult } from './lib/usage.ts';
import { createEncodeRerankStage } from './stages/encode.ts';
import { normalizeRerankResponse } from './stages/normalize-response.ts';
import { createParseRerankStage } from './stages/parse.ts';
import {
  gatewayFactsFor,
  type GatewayHttpRequestFacts,
  type HttpResponseExit,
  type SelectedCandidate,
  type UsageObservation,
} from '../../common/facts.ts';
import { localHttpHead, openaiErrorPayload } from '../../common/lib/errors.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { storeUsage } from '../../common/stages/store-usage.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import { rerankRequestIncompatibility } from '@floway-dev/protocols/rerank';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = gatewayFactsFor<'rerank'>();

export const createRerankHttpPipeline = (
  plugins: readonly UpstreamPlugin[],
  dialect: RerankSourceProtocol,
): Pipeline<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices> => {
  const targets = operationTargetsFor(plugins, 'rerank');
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
    createParseRerankStage(dialect),
    createEncodeRerankStage(dialect),
    createDiscoverCandidatesStage<'rerank'>({
      name: `rerank.${dialect}.discover-candidates`,
      kind: 'rerank',
      supports: ({ upstream, model }) =>
        Object.hasOwn(targets, upstream.kind)
        && model.endpoints.rerank !== undefined
        && model.rerankTarget !== undefined,
      incompatibility: ({ model }, request) => {
        if (model.rerankTarget === undefined) throw new Error(`Rerank model ${model.id} has no outbound target`);
        return rerankRequestIncompatibility(model.rerankTarget.protocol, request);
      },
      onEmpty: ({ requestedModel, exists, incompatibilities }) => {
        const message = incompatibilities.length > 0
          ? `Model ${requestedModel} does not support this rerank request: ${incompatibilities.join('; ')}.`
          : exists
            ? `Model ${requestedModel} does not support rerank.`
            : `Model ${requestedModel} is not available on any configured upstream.`;
        return {
          http: localHttpHead(exists ? 400 : 404),
          outcome: { kind: 'error', source: 'local', error: openaiErrorPayload(message) },
        };
      },
    }),
    createFailoverStage<'rerank'>({ name: `rerank.${dialect}.failover` }),
    createMeasurePerformanceStage<'rerank'>({
      name: `rerank.${dialect}.measure-performance`,
      operation: 'rerank',
    }),
    normalizeRerankResponse,
    storeUsage,
    createComputeUsageStage<'rerank'>({
      name: `rerank.${dialect}.compute-usage`,
      result: measureRerankResult,
    }),
  ] as const;
  return Object.keys(targets).length > 0
    ? compose(`rerank.${dialect}.http`, {
        entry,
        exit,
        stages,
        ending: createDispatchProviderStage('rerank'),
        targets,
      })
    : compose(`rerank.${dialect}.http`, {
        entry,
        exit,
        stages,
        ending: createUnsupportedProviderStage('rerank'),
      });
};
