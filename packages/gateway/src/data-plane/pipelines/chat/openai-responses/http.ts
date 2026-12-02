import { createCompleteResponseResourceStage } from './stages/complete-response-resource.ts';
import {
  createEncodeOpenAIResponsesHttpStage,
  type CreateEncodeOpenAIResponsesHttpStageOptions,
} from './stages/encode-http.ts';
import { enterOpenAIResponsesBodyStage } from './stages/enter-body.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import { projectOpenAIResponsesAffinityStage } from './stages/project-affinity.ts';
import { openAIResponsesStatefulSessionStage } from './stages/stateful-session.ts';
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
  type OpenAIResponsesHttpDelivery,
} from '../common/facts.ts';
import {
  noViableCandidateFailure,
  openaiResponsesServeFailureError,
} from '../common/lib/protocol-errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';

export interface CreateOpenAIResponsesHttpPipelineOptions {
  readonly body: ChatBodyPipeline<'openaiResponses'> | (() => ChatBodyPipeline<'openaiResponses'>);
  readonly encode?: CreateEncodeOpenAIResponsesHttpStageOptions;
}

export const createOpenAIResponsesHttpPipeline = (
  options: CreateOpenAIResponsesHttpPipelineOptions,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> =>
  chatOperationFacts<'openaiResponses', OpenAIResponsesHttpDelivery>().compose(
    'chat:openai-responses:http',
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
        parseOpenAIResponsesHttpStage,
        createEncodeOpenAIResponsesHttpStage(options.encode),
        createCompleteResponseResourceStage<OpenAIResponsesHttpDelivery>(),
        createResolveCandidatesStage({ kind: 'chat' }),
        openAIResponsesStatefulSessionStage,
        createFailoverStage<'openaiResponses'>({
          name: 'failover:openai-responses',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            openaiResponsesServeFailureError(noViableCandidateFailure(sawModel, requestedModel)),
        }),
        projectOpenAIResponsesAffinityStage,
      ],
      ending: enterOpenAIResponsesBodyStage,
      targets: {
        body: options.body,
      },
    },
  );
