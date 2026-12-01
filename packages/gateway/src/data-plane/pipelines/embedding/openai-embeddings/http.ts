import { parseOpenAIEmbeddings } from './stages/parse.ts';
import {
  gatewayFactsFor,
  type GatewayHttpRequestFacts,
  type HttpResponseExit,
  type SelectedCandidate,
  type UsageObservation,
} from '../../common/facts.ts';
import { localHttpHead, openaiErrorPayload } from '../../common/lib/errors.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import { requestOnlyUsageMeasurement, tokenUsage, tokenUsageMeasurement } from '../../common/lib/telemetry/usage.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createEncodeJsonStage } from '../../common/stages/encode-json.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { storeUsage } from '../../common/stages/store-usage.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = gatewayFactsFor<'openaiEmbeddings'>();

export const createOpenAIEmbeddingsHttpPipeline = (
  plugins: readonly UpstreamPlugin[],
): Pipeline<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices> => {
  const targets = operationTargetsFor(plugins, 'openaiEmbeddings');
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
    parseOpenAIEmbeddings,
    createEncodeJsonStage<'openaiEmbeddings'>({ name: 'openaiEmbeddings.encode' }),
    createDiscoverCandidatesStage<'openaiEmbeddings'>({
      name: 'openaiEmbeddings.discover-candidates',
      kind: 'embedding',
      supports: ({ upstream, model }) =>
        Object.hasOwn(targets, upstream.kind) && model.endpoints.openaiEmbeddings !== undefined,
      onEmpty: ({ requestedModel, exists }) => ({
        http: localHttpHead(exists ? 400 : 404),
        outcome: {
          kind: 'error',
          source: 'local',
          error: openaiErrorPayload(
            exists
              ? `Model ${requestedModel} does not support the /embeddings endpoint.`
              : `Model ${requestedModel} is not available on any configured upstream.`,
          ),
        },
      }),
    }),
    createFailoverStage<'openaiEmbeddings'>({ name: 'openaiEmbeddings.failover' }),
    createMeasurePerformanceStage<'openaiEmbeddings'>({
      name: 'openaiEmbeddings.measure-performance',
      operation: 'embeddings',
    }),
    storeUsage,
    createComputeUsageStage<'openaiEmbeddings'>({
      name: 'openaiEmbeddings.compute-usage',
      result: ({ usage }) => {
        const promptTokens = isJsonObject(usage) ? usage.prompt_tokens : undefined;
        return [
          typeof promptTokens === 'number'
            ? tokenUsageMeasurement(tokenUsage({ input: promptTokens }))
            : requestOnlyUsageMeasurement(),
        ];
      },
    }),
  ] as const;
  return Object.keys(targets).length > 0
    ? compose('openaiEmbeddings.http', {
        entry,
        exit,
        stages,
        ending: createDispatchProviderStage('openaiEmbeddings'),
        targets,
      })
    : compose('openaiEmbeddings.http', {
        entry,
        exit,
        stages,
        ending: createUnsupportedProviderStage('openaiEmbeddings'),
      });
};
