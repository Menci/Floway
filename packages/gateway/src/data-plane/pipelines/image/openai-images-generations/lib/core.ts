import { localHttpHead, openaiErrorPayload } from '../../../common/lib/errors.ts';
import { operationTargetsFor } from '../../../common/lib/plugins.ts';
import {
  requestOnlyUsageMeasurement,
  tokenUsageFromOpenAIImagesBody,
  tokenUsageMeasurement,
} from '../../../common/lib/telemetry/usage.ts';
import { createComputeUsageStage } from '../../../common/stages/compute-usage.ts';
import { createDiscoverCandidatesStage } from '../../../common/stages/discover-candidates.ts';
import { createDispatchProviderStage } from '../../../common/stages/dispatch-provider.ts';
import { createFailoverStage } from '../../../common/stages/failover.ts';
import { createMeasurePerformanceStage } from '../../../common/stages/measure-performance.ts';
import { storeUsage } from '../../../common/stages/store-usage.ts';
import { prepareOpenAIImagesGenerations } from '../stages/prepare.ts';
import type { OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const imageUsage = (value: unknown) => {
  const observed = tokenUsageFromOpenAIImagesBody(value);
  return observed === null ? undefined : [tokenUsageMeasurement(observed)];
};

export const createOpenAIImagesGenerationsCore = (plugins: readonly UpstreamPlugin[]) => {
  const targets = operationTargetsFor(plugins, 'openaiImagesGenerations');
  return {
    targets,
    ending: createDispatchProviderStage('openaiImagesGenerations'),
    stages: [
      prepareOpenAIImagesGenerations,
      createDiscoverCandidatesStage<'openaiImagesGenerations'>({
        name: 'openaiImagesGenerations.discover-candidates',
        kind: 'image',
        supports: ({ upstream, model }) =>
          Object.hasOwn(targets, upstream.kind) && model.endpoints.openaiImagesGenerations !== undefined,
        onEmpty: ({ requestedModel, exists }) => ({
          http: localHttpHead(exists ? 400 : 404),
          outcome: {
            kind: 'error',
            source: 'local',
            error: openaiErrorPayload(
              exists
                ? `Model ${requestedModel} does not support the /images/generations endpoint.`
                : `Model ${requestedModel} is not available on any configured upstream.`,
            ),
          },
        }),
      }),
      createFailoverStage<'openaiImagesGenerations'>({ name: 'openaiImagesGenerations.failover' }),
      createMeasurePerformanceStage<'openaiImagesGenerations'>({
        name: 'openaiImagesGenerations.measure-performance',
        operation: 'image_generation',
      }),
      storeUsage,
      createComputeUsageStage<'openaiImagesGenerations'>({
        name: 'openaiImagesGenerations.compute-usage',
        result: value => imageUsage(value) ?? [requestOnlyUsageMeasurement()],
        stream: () => ({
          frame: ({ data }: OpenAIImagesStreamItem) => imageUsage(data),
          done: () => [requestOnlyUsageMeasurement()],
        }),
      }),
    ] as const,
  };
};
