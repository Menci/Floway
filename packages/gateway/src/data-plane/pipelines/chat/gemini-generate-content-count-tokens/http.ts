import { encodeGeminiGenerateContentCountTokensStage } from './stages/encode.ts';
import { parseGeminiGenerateContentCountTokensStage } from './stages/parse.ts';
import type {
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  SelectedCandidate,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveAffinityStage } from '../../common/stages/resolve-affinity.ts';
import {
  chatOperationFacts,
  type ChatCountTokensBodyPipeline,
} from '../common/facts.ts';
import {
  geminiServeFailureError,
  noViableCandidateFailure,
} from '../common/lib/protocol-errors.ts';
import { createEnterBodyStage } from '../common/stages/enter-body.ts';
import { analyzeGeminiGenerateContentAffinity } from '../gemini-generate-content/lib/affinity.ts';
import { geminiGenerateContentCountTokensTargetPicker } from '../gemini-generate-content/lib/shaping.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ComposedPipeline } from '@floway-dev/pipeline';

export interface CreateGeminiGenerateContentCountTokensHttpPipelineOptions {
  readonly body:
    | ChatCountTokensBodyPipeline<'geminiGenerateContentCountTokens'>
    | (() => ChatCountTokensBodyPipeline<'geminiGenerateContentCountTokens'>);
}

export const createGeminiGenerateContentCountTokensHttpPipeline = (
  options: CreateGeminiGenerateContentCountTokensHttpPipelineOptions,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> =>
  chatOperationFacts('geminiGenerateContentCountTokens').compose(
    'chat:gemini-generate-content-count-tokens:http',
    {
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
      },
      stages: [
        parseGeminiGenerateContentCountTokensStage,
        encodeGeminiGenerateContentCountTokensStage,
        createDiscoverCandidatesStage({ kind: 'chat' }),
        createResolveAffinityStage<'geminiGenerateContentCountTokens'>({
          name: 'resolve-affinity:gemini-generate-content-count-tokens',
          filterCandidate: candidate => geminiGenerateContentCountTokensTargetPicker.canServe(candidate.model.endpoints),
          analyze: analyzeGeminiGenerateContentAffinity,
          onFailure: failure => geminiServeFailureError(failure, 'countTokens'),
        }),
        createFailoverStage<'geminiGenerateContentCountTokens'>({
          name: 'failover:gemini-generate-content-count-tokens',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            geminiServeFailureError(noViableCandidateFailure(sawModel, requestedModel), 'countTokens'),
        }),
      ],
      ending: createEnterBodyStage({
        name: 'enter-body:gemini-generate-content-count-tokens',
        op: 'geminiGenerateContentCountTokens',
        preparePayload: async (payload, candidate, scope) => {
          const analysis = await analyzeGeminiGenerateContentAffinity(payload, scope.services.affinityCodec);
          const evaluation = analysis.evaluateCandidate(candidate);
          return evaluation.kind === 'accepted' ? evaluation.materialize() : payload;
        },
      }),
      targets: {
        body: options.body,
      },
    },
  );
