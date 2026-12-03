import { createOpenAIImagesGenerationsEgressPipeline } from './egress.ts';
import { openaiImagesGenerationsEncodeStage } from './stages/encode.ts';
import { openaiImagesGenerationsParseStage } from './stages/parse.ts';
import {
  gatewayOperationFacts,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createEnterEgressStage } from '../../common/stages/enter-egress.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ComposedPipeline, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIImagesGenerationsHttpPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> => gatewayOperationFacts<'openaiImagesGenerations'>().compose('image:openai-images-generations:http', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    selectedCandidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [
    openaiImagesGenerationsParseStage,
    openaiImagesGenerationsEncodeStage,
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
});
