import { createOpenAIImagesEditsEgressPipeline } from './egress.ts';
import { openaiImagesEditsFinalizeOperationStage } from './stages/finalize-operation.ts';
import {
  gatewayOperationFacts,
  type OpenAIImagesEditsOperationEntry,
} from '../../common/facts.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createEnterEgressStage } from '../../common/stages/enter-egress.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import type { OpenAIImagesEditsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIImagesEditsOperationEntry = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAIImagesEditsOperationEntry => asEntry(
  gatewayOperationFacts<'openaiImagesEdits'>().compose('image:openai-images-edits:operation', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      requestedModel: required<string>(),
      payload: required<OpenAIImagesEditsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
    },
    stages: [
      openaiImagesEditsFinalizeOperationStage,
      createDiscoverCandidatesStage({
        kind: 'image',
        name: 'discover-candidates:openai-images-edits',
        filter: candidate => candidate.model.endpoints.openaiImagesEdits !== undefined,
      }),
      createFailoverStage<'openaiImagesEdits'>({
        name: 'failover:openai-images-edits',
        onEmptyCandidates: ({ requestedModel, sawModel }) => ({
          source: 'local',
          status: sawModel ? 400 : 404,
          body: {
            error: {
              type: 'api_error',
              message: sawModel
                ? `Model ${requestedModel} does not support the /images/edits endpoint.`
                : `Model ${requestedModel} is not available on any configured upstream.`,
            },
          },
        }),
      }),
    ],
    ending: createEnterEgressStage<'openaiImagesEdits'>('enter-egress:openai-images-edits'),
    targets: {
      egress: createOpenAIImagesEditsEgressPipeline(plugins),
    },
  }),
);
