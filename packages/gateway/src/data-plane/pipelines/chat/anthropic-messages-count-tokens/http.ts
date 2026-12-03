import { encodeAnthropicMessagesCountTokensHttpStage } from './stages/encode-http.ts';
import { parseAnthropicMessagesCountTokensHttpStage } from './stages/parse-http.ts';
import type {
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  SelectedCandidate,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveAffinityStage } from '../../common/stages/resolve-affinity.ts';
import { analyzeAnthropicMessagesAffinity } from '../anthropic-messages/lib/affinity.ts';
import { anthropicMessagesCountTokensTarget } from '../anthropic-messages/lib/request-shaping.ts';
import {
  chatOperationFacts,
  type ChatCountTokensBodyPipeline,
} from '../common/facts.ts';
import {
  anthropicServeFailureError,
  noViableCandidateFailure,
} from '../common/lib/protocol-errors.ts';
import { createEnterBodyStage } from '../common/stages/enter-body.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ComposedPipeline } from '@floway-dev/pipeline';

export interface CreateAnthropicMessagesCountTokensHttpPipelineOptions {
  readonly body:
    | ChatCountTokensBodyPipeline<'anthropicMessagesCountTokens'>
    | (() => ChatCountTokensBodyPipeline<'anthropicMessagesCountTokens'>);
}

export const createAnthropicMessagesCountTokensHttpPipeline = (
  options: CreateAnthropicMessagesCountTokensHttpPipelineOptions,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> =>
  chatOperationFacts('anthropicMessagesCountTokens').compose(
    'chat:anthropic-messages-count-tokens:http',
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
        parseAnthropicMessagesCountTokensHttpStage,
        encodeAnthropicMessagesCountTokensHttpStage,
        createDiscoverCandidatesStage({ kind: 'chat' }),
        createResolveAffinityStage<'anthropicMessagesCountTokens'>({
          name: 'resolve-affinity:anthropic-messages-count-tokens',
          filterCandidate: candidate => anthropicMessagesCountTokensTarget.canServe(candidate.model.endpoints),
          analyze: (payload, codec) => analyzeAnthropicMessagesAffinity(payload.body, codec),
          onFailure: failure => anthropicServeFailureError(failure, 'countTokens'),
        }),
        createFailoverStage<'anthropicMessagesCountTokens'>({
          name: 'failover:anthropic-messages-count-tokens',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            anthropicServeFailureError(noViableCandidateFailure(sawModel, requestedModel), 'countTokens'),
        }),
      ],
      ending: createEnterBodyStage({
        name: 'enter-body:anthropic-messages-count-tokens',
        op: 'anthropicMessagesCountTokens',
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
