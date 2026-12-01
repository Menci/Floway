import { geminiGenerateContentCountTokensAffinityIngressStage } from './stages/affinity-ingress.ts';
import { encodeGeminiGenerateContentCountTokensStage } from './stages/encode.ts';
import { enterGeminiGenerateContentCountTokensBodyStage } from './stages/enter-body.ts';
import { parseGeminiGenerateContentCountTokensStage } from './stages/parse.ts';
import type {
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
} from '../../../http/serve-pipeline-http.ts';
import type {
  GatewayAuth,
  SelectedCandidate,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveCandidatesStage } from '../../common/stages/resolve-candidates.ts';
import {
  chatOperationFacts,
  type ChatCountTokensBodyPipeline,
} from '../common/facts.ts';
import {
  geminiServeFailureError,
  noViableCandidateFailure,
} from '../common/lib/protocol-errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Pipeline } from '@floway-dev/pipeline';

export interface CreateGeminiGenerateContentCountTokensHttpPipelineOptions {
  readonly body:
    | ChatCountTokensBodyPipeline<'geminiGenerateContentCountTokens'>
    | (() => ChatCountTokensBodyPipeline<'geminiGenerateContentCountTokens'>);
}

export const createGeminiGenerateContentCountTokensHttpPipeline = (
  options: CreateGeminiGenerateContentCountTokensHttpPipelineOptions,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> =>
  chatOperationFacts<'geminiGenerateContentCountTokens'>().compose(
    'chat:gemini-generate-content-count-tokens:http',
    {
      entry: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      stages: [
        parseGeminiGenerateContentCountTokensStage,
        encodeGeminiGenerateContentCountTokensStage,
        createResolveCandidatesStage({ kind: 'chat' }),
        geminiGenerateContentCountTokensAffinityIngressStage,
        createFailoverStage<'geminiGenerateContentCountTokens'>({
          name: 'failover:gemini-generate-content-count-tokens',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            geminiServeFailureError(noViableCandidateFailure(sawModel, requestedModel), 'countTokens'),
        }),
      ],
      ending: enterGeminiGenerateContentCountTokensBodyStage,
      targets: {
        body: options.body,
      },
    },
  );
