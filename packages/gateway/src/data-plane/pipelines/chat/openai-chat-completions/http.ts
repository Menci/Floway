import { openaiChatCompletionsAffinityEgressStage } from './stages/affinity-egress.ts';
import { openaiChatCompletionsAffinityIngressStage } from './stages/affinity-ingress.ts';
import {
  createOpenAIChatCompletionsEncodeStage,
  type OpenAIChatCompletionsEncodeStageOptions,
} from './stages/encode.ts';
import { enterOpenAIChatCompletionsBodyStage } from './stages/enter-body.ts';
import { parseOpenAIChatCompletionsStage } from './stages/parse.ts';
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
  type OpenAIChatCompletionsDelivery,
} from '../common/facts.ts';
import {
  noViableCandidateFailure,
  openaiChatCompletionsServeFailureError,
} from '../common/lib/protocol-errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';

export interface CreateOpenAIChatCompletionsHttpPipelineOptions {
  readonly body: ChatBodyPipeline<'openaiChatCompletions'> | (() => ChatBodyPipeline<'openaiChatCompletions'>);
  readonly encode?: OpenAIChatCompletionsEncodeStageOptions;
}

export const createOpenAIChatCompletionsHttpPipeline = (
  options: CreateOpenAIChatCompletionsHttpPipelineOptions,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> =>
  chatOperationFacts<'openaiChatCompletions', OpenAIChatCompletionsDelivery>().compose(
    'chat:openai-chat-completions:http',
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
        parseOpenAIChatCompletionsStage,
        createOpenAIChatCompletionsEncodeStage(options.encode),
        createResolveCandidatesStage({ kind: 'chat' }),
        openaiChatCompletionsAffinityIngressStage,
        openaiChatCompletionsAffinityEgressStage,
        createFailoverStage<'openaiChatCompletions'>({
          name: 'failover:openai-chat-completions',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            openaiChatCompletionsServeFailureError(noViableCandidateFailure(sawModel, requestedModel)),
        }),
      ],
      ending: enterOpenAIChatCompletionsBodyStage,
      targets: {
        body: options.body,
      },
    },
  );
