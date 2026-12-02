import { anthropicMessagesAffinityStage } from './stages/affinity.ts';
import {
  createEncodeAnthropicMessagesHttpStage,
  type CreateEncodeAnthropicMessagesHttpStageOptions,
} from './stages/encode-http.ts';
import { enterAnthropicMessagesBodyStage } from './stages/enter-body.ts';
import { parseAnthropicMessagesHttpStage } from './stages/parse-http.ts';
import { projectAnthropicMessagesAffinityStage } from './stages/project-affinity.ts';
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
  type AnthropicMessagesDelivery,
  type ChatBodyPipeline,
} from '../common/facts.ts';
import {
  anthropicServeFailureError,
  noViableCandidateFailure,
} from '../common/lib/protocol-errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';

export interface CreateAnthropicMessagesHttpPipelineOptions {
  readonly body: ChatBodyPipeline<'anthropicMessages'> | (() => ChatBodyPipeline<'anthropicMessages'>);
  readonly encode?: CreateEncodeAnthropicMessagesHttpStageOptions;
}

export const createAnthropicMessagesHttpPipeline = (
  options: CreateAnthropicMessagesHttpPipelineOptions,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> =>
  chatOperationFacts<'anthropicMessages', AnthropicMessagesDelivery>().compose(
    'chat:anthropic-messages:http',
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
        parseAnthropicMessagesHttpStage,
        createEncodeAnthropicMessagesHttpStage(options.encode),
        createResolveCandidatesStage({ kind: 'chat' }),
        anthropicMessagesAffinityStage,
        createFailoverStage<'anthropicMessages'>({
          name: 'failover:anthropic-messages',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            anthropicServeFailureError(noViableCandidateFailure(sawModel, requestedModel), 'generate'),
        }),
        projectAnthropicMessagesAffinityStage,
      ],
      ending: enterAnthropicMessagesBodyStage,
      targets: {
        body: options.body,
      },
    },
  );
