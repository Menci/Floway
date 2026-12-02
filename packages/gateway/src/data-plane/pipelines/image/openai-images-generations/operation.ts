import { createOpenAIImagesGenerationsEgressPipeline } from './egress.ts';
import {
  gatewayOperationFacts,
  type GatewayAuth,
  type OpenAIImagesGenerationsOperationEntry,
} from '../../common/facts.ts';
import { createEnterEgressStage } from '../../common/stages/enter-egress.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveCandidatesStage } from '../../common/stages/resolve-candidates.ts';
import { createOpenAIImagesFinalizeOperationStage } from '../common/stages/finalize-operation.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIImagesGenerationsOperationEntry = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): OpenAIImagesGenerationsOperationEntry => asEntry(
  gatewayOperationFacts<'openaiImagesGenerations'>().compose('openai-images-generations:operation', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      payload: required<OpenAIImagesGenerationsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
    },
    stages: [
      createOpenAIImagesFinalizeOperationStage<'openaiImagesGenerations'>('openai-images-generations:finalize-operation'),
      createResolveCandidatesStage({
        kind: 'image',
        name: 'openai-images-generations:resolve-candidates',
        filter: candidate => candidate.model.endpoints.openaiImagesGenerations !== undefined,
      }),
      createFailoverStage<'openaiImagesGenerations'>({
        name: 'openai-images-generations:failover',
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
    ending: createEnterEgressStage<'openaiImagesGenerations'>('openai-images-generations:enter-egress'),
    targets: {
      egress: createOpenAIImagesGenerationsEgressPipeline(plugins),
    },
  }),
);
