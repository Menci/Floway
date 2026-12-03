import { analyzeAnthropicMessagesAffinity } from './lib/affinity.ts';
import { anthropicMessagesGenerateTarget } from './lib/request-shaping.ts';
import { anthropicMessagesAffinityEgressStage } from './stages/affinity-egress.ts';
import {
  createEncodeAnthropicMessagesHttpStage,
  type CreateEncodeAnthropicMessagesHttpStageOptions,
} from './stages/encode-http.ts';
import { parseAnthropicMessagesHttpStage } from './stages/parse-http.ts';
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
  anthropicMessagesHttpFacts,
  type ChatBodyPipeline,
} from '../common/facts.ts';
import {
  anthropicServeFailureError,
  noViableCandidateFailure,
} from '../common/lib/protocol-errors.ts';
import { createEnterBodyStage } from '../common/stages/enter-body.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ComposedPipeline, type Deferred } from '@floway-dev/pipeline';

export interface CreateAnthropicMessagesHttpPipelineOptions {
  readonly body: ChatBodyPipeline<'anthropicMessages'> | (() => ChatBodyPipeline<'anthropicMessages'>);
  readonly encode?: CreateEncodeAnthropicMessagesHttpStageOptions;
}

export const createAnthropicMessagesHttpPipeline = (
  options: CreateAnthropicMessagesHttpPipelineOptions,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> =>
  anthropicMessagesHttpFacts.compose(
    'chat:anthropic-messages:http',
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
        parseAnthropicMessagesHttpStage,
        createEncodeAnthropicMessagesHttpStage(options.encode),
        createDiscoverCandidatesStage({ kind: 'chat' }),
        createResolveAffinityStage<'anthropicMessages'>({
          name: 'resolve-affinity:anthropic-messages',
          filterCandidate: candidate => anthropicMessagesGenerateTarget.canServe(candidate.model.endpoints),
          analyze: (payload, codec) => analyzeAnthropicMessagesAffinity(payload.body, codec),
          onFailure: failure => anthropicServeFailureError(failure, 'generate'),
        }),
        anthropicMessagesAffinityEgressStage,
        createFailoverStage<'anthropicMessages'>({
          name: 'failover:anthropic-messages',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            anthropicServeFailureError(noViableCandidateFailure(sawModel, requestedModel), 'generate'),
        }),
      ],
      ending: createEnterBodyStage({
        name: 'enter-body:anthropic-messages',
        op: 'anthropicMessages',
        preparePayload: async (payload, candidate, scope) => {
          const analysis = await analyzeAnthropicMessagesAffinity(payload.body, scope.services.affinityCodec);
          const evaluation = analysis.evaluateCandidate(candidate);
          return evaluation.kind === 'accepted'
            ? { ...payload, body: evaluation.materialize() }
            : payload;
        },
      }),
      targets: {
        body: options.body,
      },
    },
  );
