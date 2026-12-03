import { analyzeGeminiGenerateContentAffinity } from './lib/affinity.ts';
import { geminiGenerateContentTargetPicker } from './lib/shaping.ts';
import { geminiGenerateContentAffinityEgressStage } from './stages/affinity-egress.ts';
import {
  createGeminiGenerateContentEncodeStage,
  type GeminiGenerateContentEncodeStageOptions,
} from './stages/encode.ts';
import { parseGeminiGenerateContentStage } from './stages/parse.ts';
import type {
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  SelectedCandidate,
  UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveAffinityStage } from '../../common/stages/resolve-affinity.ts';
import {
  geminiGenerateContentHttpFacts,
  type ChatBodyPipeline,
} from '../common/facts.ts';
import {
  geminiServeFailureError,
  noViableCandidateFailure,
} from '../common/lib/protocol-errors.ts';
import { createEnterBodyStage } from '../common/stages/enter-body.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ComposedPipeline, type Deferred } from '@floway-dev/pipeline';

export interface CreateGeminiGenerateContentHttpPipelineOptions {
  readonly body: ChatBodyPipeline<'geminiGenerateContent'> | (() => ChatBodyPipeline<'geminiGenerateContent'>);
  readonly encode?: GeminiGenerateContentEncodeStageOptions;
}

export const createGeminiGenerateContentHttpPipeline = (
  options: CreateGeminiGenerateContentHttpPipelineOptions,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> =>
  geminiGenerateContentHttpFacts.compose(
    'chat:gemini-generate-content:http',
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
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [
        parseGeminiGenerateContentStage,
        createGeminiGenerateContentEncodeStage(options.encode),
        createDiscoverCandidatesStage({ kind: 'chat' }),
        createResolveAffinityStage<'geminiGenerateContent'>({
          name: 'resolve-affinity:gemini-generate-content',
          filterCandidate: candidate => geminiGenerateContentTargetPicker.canServe(candidate.model.endpoints),
          analyze: analyzeGeminiGenerateContentAffinity,
          onFailure: failure => geminiServeFailureError(failure, 'generate'),
        }),
        geminiGenerateContentAffinityEgressStage,
        createFailoverStage<'geminiGenerateContent'>({
          name: 'failover:gemini-generate-content',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            geminiServeFailureError(noViableCandidateFailure(sawModel, requestedModel), 'generate'),
        }),
      ],
      ending: createEnterBodyStage({
        name: 'enter-body:gemini-generate-content',
        op: 'geminiGenerateContent',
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
