import { encodeAnthropicMessagesCountTokensHttpStage } from './stages/encode-http.ts';
import { enterAnthropicMessagesCountTokensBodyStage } from './stages/enter-body.ts';
import { filterAnthropicMessagesCountTokensCandidatesStage } from './stages/filter-candidates.ts';
import { parseAnthropicMessagesCountTokensHttpStage } from './stages/parse-http.ts';
import { projectAnthropicMessagesCountTokensAffinityStage } from './stages/project-affinity.ts';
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
  anthropicServeFailureError,
  noViableCandidateFailure,
} from '../common/lib/protocol-errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Pipeline } from '@floway-dev/pipeline';

export interface CreateAnthropicMessagesCountTokensHttpPipelineOptions {
  readonly body:
    | ChatCountTokensBodyPipeline<'anthropicMessagesCountTokens'>
    | (() => ChatCountTokensBodyPipeline<'anthropicMessagesCountTokens'>);
}

export const createAnthropicMessagesCountTokensHttpPipeline = (
  options: CreateAnthropicMessagesCountTokensHttpPipelineOptions,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> =>
  chatOperationFacts<'anthropicMessagesCountTokens'>().compose(
    'chat:anthropic-messages-count-tokens:http',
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
        parseAnthropicMessagesCountTokensHttpStage,
        encodeAnthropicMessagesCountTokensHttpStage,
        createResolveCandidatesStage({ kind: 'chat' }),
        filterAnthropicMessagesCountTokensCandidatesStage,
        createFailoverStage<'anthropicMessagesCountTokens'>({
          name: 'failover:anthropic-messages-count-tokens',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            anthropicServeFailureError(noViableCandidateFailure(sawModel, requestedModel), 'countTokens'),
        }),
        projectAnthropicMessagesCountTokensAffinityStage,
      ],
      ending: enterAnthropicMessagesCountTokensBodyStage,
      targets: {
        body: options.body,
      },
    },
  );
