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
import { prepareOpenAIImagesEdits } from '../stages/prepare.ts';
import type { OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const imageUsage = (value: unknown) => {
  const observed = tokenUsageFromOpenAIImagesBody(value);
  return observed === null ? undefined : [tokenUsageMeasurement(observed)];
};

export const createOpenAIImagesEditsCore = (plugins: readonly UpstreamPlugin[]) => {
  const targets = operationTargetsFor(plugins, 'openaiImagesEdits');
  return {
    targets,
    ending: createDispatchProviderStage('openaiImagesEdits'),
    stages: [
      prepareOpenAIImagesEdits,
      createDiscoverCandidatesStage<'openaiImagesEdits'>({
        name: 'openaiImagesEdits.discover-candidates',
        kind: 'image',
        supports: ({ upstream, model }) =>
          Object.hasOwn(targets, upstream.kind) && model.endpoints.openaiImagesEdits !== undefined,
        onEmpty: ({ requestedModel, exists }) => ({
          http: localHttpHead(exists ? 400 : 404),
          outcome: {
            kind: 'error',
            source: 'local',
            error: openaiErrorPayload(
              exists
                ? `Model ${requestedModel} does not support the /images/edits endpoint.`
                : `Model ${requestedModel} is not available on any configured upstream.`,
            ),
          },
        }),
      }),
      createFailoverStage<'openaiImagesEdits'>({ name: 'openaiImagesEdits.failover' }),
      createMeasurePerformanceStage<'openaiImagesEdits'>({
        name: 'openaiImagesEdits.measure-performance',
        operation: 'image_edit',
      }),
      storeUsage,
      createComputeUsageStage<'openaiImagesEdits'>({
        name: 'openaiImagesEdits.compute-usage',
        result: value => imageUsage(value) ?? [requestOnlyUsageMeasurement()],
        stream: () => ({
          frame: ({ data }: OpenAIImagesStreamItem) => imageUsage(data),
          done: () => [requestOnlyUsageMeasurement()],
        }),
      }),
    ] as const,
  };
};
