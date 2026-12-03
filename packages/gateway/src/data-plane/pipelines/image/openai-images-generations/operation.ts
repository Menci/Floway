import { createOpenAIImagesGenerationsEgressPipeline } from './egress.ts';
import { openaiImagesGenerationsFinalizeOperationStage } from './stages/finalize-operation.ts';
import {
  gatewayOperationFacts,
  type OpenAIImagesGenerationsOperationEntry,
} from '../../common/facts.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createEnterEgressStage } from '../../common/stages/enter-egress.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIImagesGenerationsOperationEntry = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAIImagesGenerationsOperationEntry => asEntry(
  gatewayOperationFacts<'openaiImagesGenerations'>().compose('image:openai-images-generations:operation', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      requestedModel: required<string>(),
      payload: required<OpenAIImagesGenerationsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
    },
    stages: [
      openaiImagesGenerationsFinalizeOperationStage,
      createDiscoverCandidatesStage({
        kind: 'image',
        name: 'discover-candidates:openai-images-generations',
        filter: candidate => candidate.model.endpoints.openaiImagesGenerations !== undefined,
      }),
      createFailoverStage<'openaiImagesGenerations'>({
        name: 'failover:openai-images-generations',
        onEmptyCandidates: ({ requestedModel, sawModel }) => ({
          source: 'local',
          status: sawModel ? 400 : 404,
          body: {
            error: {
              type: 'api_error',
              message: sawModel
                ? `Model ${requestedModel} does not support the /images/generations endpoint.`
                : `Model ${requestedModel} is not available on any configured upstream.`,
            },
          },
        }),
      }),
    ],
    ending: createEnterEgressStage<'openaiImagesGenerations'>('enter-egress:openai-images-generations'),
    targets: {
      egress: createOpenAIImagesGenerationsEgressPipeline(plugins),
    },
  }),
);
