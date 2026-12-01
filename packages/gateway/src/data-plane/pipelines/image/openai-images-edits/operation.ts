import { createOpenAIImagesEditsEgressPipeline } from './egress.ts';
import { openaiImagesEditsFilterCandidatesStage } from './stages/filter-candidates.ts';
import {
  gatewayOperationFacts,
  type GatewayAuth,
  type OpenAIImagesEditsOperationEntry,
} from '../../common/facts.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveCandidatesStage } from '../../common/stages/resolve-candidates.ts';
import { createOpenAIImagesEnterEgressStage } from '../common/stages/enter-egress.ts';
import { createOpenAIImagesFinalizeOperationStage } from '../common/stages/finalize-operation.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import type { OpenAIImagesEditsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIImagesEditsOperationEntry = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): OpenAIImagesEditsOperationEntry => asEntry(
  gatewayOperationFacts<'openaiImagesEdits'>().compose('openai-images-edits:operation', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      payload: required<OpenAIImagesEditsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
    },
    stages: [
      createOpenAIImagesFinalizeOperationStage<'openaiImagesEdits'>('openai-images-edits:finalize-operation'),
      createResolveCandidatesStage({ kind: 'image', name: 'openai-images-edits:resolve-candidates' }),
      openaiImagesEditsFilterCandidatesStage,
      createFailoverStage<'openaiImagesEdits'>({
        name: 'openai-images-edits:failover',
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
    ending: createOpenAIImagesEnterEgressStage<'openaiImagesEdits'>('openai-images-edits:enter-egress'),
    targets: {
      egress: createOpenAIImagesEditsEgressPipeline(plugins),
    },
  }),
);
