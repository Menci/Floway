import { geminiGenerateContentAffinityEgressStage } from './stages/affinity-egress.ts';
import { geminiGenerateContentAffinityIngressStage } from './stages/affinity-ingress.ts';
import {
  createGeminiGenerateContentEncodeStage,
  type GeminiGenerateContentEncodeStageOptions,
} from './stages/encode.ts';
import { enterGeminiGenerateContentBodyStage } from './stages/enter-body.ts';
import { parseGeminiGenerateContentStage } from './stages/parse.ts';
import type {
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
} from '../../../http/serve-pipeline-http.ts';
import type {
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveCandidatesStage } from '../../common/stages/resolve-candidates.ts';
import {
  chatOperationFacts,
  type ChatBodyPipeline,
  type GeminiGenerateContentDelivery,
} from '../common/facts.ts';
import {
  geminiServeFailureError,
  noViableCandidateFailure,
} from '../common/lib/protocol-errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';

export interface CreateGeminiGenerateContentHttpPipelineOptions {
  readonly body: ChatBodyPipeline<'geminiGenerateContent'> | (() => ChatBodyPipeline<'geminiGenerateContent'>);
  readonly encode?: GeminiGenerateContentEncodeStageOptions;
}

export const createGeminiGenerateContentHttpPipeline = (
  options: CreateGeminiGenerateContentHttpPipelineOptions,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> =>
  chatOperationFacts<'geminiGenerateContent', GeminiGenerateContentDelivery>().compose(
    'chat:gemini-generate-content:http',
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
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [
        parseGeminiGenerateContentStage,
        createGeminiGenerateContentEncodeStage(options.encode),
        createResolveCandidatesStage({ kind: 'chat' }),
        geminiGenerateContentAffinityIngressStage,
        geminiGenerateContentAffinityEgressStage,
        createFailoverStage<'geminiGenerateContent'>({
          name: 'failover:gemini-generate-content',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            geminiServeFailureError(noViableCandidateFailure(sawModel, requestedModel), 'generate'),
        }),
      ],
      ending: enterGeminiGenerateContentBodyStage,
      targets: {
        body: options.body,
      },
    },
  );
