import { materializeOpenAIResponsesAffinityForCandidate } from './lib/affinity.ts';
import { createCompleteResponseResourceStage } from './stages/complete-response-resource.ts';
import {
  createEncodeOpenAIResponsesHttpStage,
  type CreateEncodeOpenAIResponsesHttpStageOptions,
} from './stages/encode-http.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import { openAIResponsesHttpStatefulSessionStage } from './stages/stateful-session.ts';
import type {
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  SelectedCandidate,
  UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import {
  openaiResponsesHttpFacts,
  type ChatBodyPipeline,
} from '../common/facts.ts';
import {
  noViableCandidateFailure,
  openaiResponsesServeFailureError,
} from '../common/lib/protocol-errors.ts';
import { createEnterBodyStage } from '../common/stages/enter-body.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ComposedPipeline, type Deferred } from '@floway-dev/pipeline';

export interface CreateOpenAIResponsesHttpPipelineOptions {
  readonly body: ChatBodyPipeline<'openaiResponses'> | (() => ChatBodyPipeline<'openaiResponses'>);
  readonly encode?: CreateEncodeOpenAIResponsesHttpStageOptions;
}

export const createOpenAIResponsesHttpPipeline = (
  options: CreateOpenAIResponsesHttpPipelineOptions,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> =>
  openaiResponsesHttpFacts.compose(
    'chat:openai-responses:http',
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
        parseOpenAIResponsesHttpStage,
        createEncodeOpenAIResponsesHttpStage(options.encode),
        createCompleteResponseResourceStage(openaiResponsesHttpFacts),
        createDiscoverCandidatesStage({ kind: 'chat' }),
        openAIResponsesHttpStatefulSessionStage,
        createFailoverStage<'openaiResponses'>({
          name: 'failover:openai-responses',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            openaiResponsesServeFailureError(noViableCandidateFailure(sawModel, requestedModel)),
        }),
      ],
      ending: createEnterBodyStage({
        name: 'openai-responses:enter-body',
        op: 'openaiResponses',
        preparePayload: (payload, candidate, scope) =>
          materializeOpenAIResponsesAffinityForCandidate(payload, candidate, scope.services.affinityCodec),
      }),
      targets: {
        body: options.body,
      },
    },
  );
