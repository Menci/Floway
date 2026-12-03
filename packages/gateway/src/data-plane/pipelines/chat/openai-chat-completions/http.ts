import { analyzeOpenAIChatCompletionsAffinity } from './lib/affinity.ts';
import { openaiChatCompletionsTargetPicker } from './lib/shaping.ts';
import { openaiChatCompletionsAffinityEgressStage } from './stages/affinity-egress.ts';
import {
  createOpenAIChatCompletionsEncodeStage,
  type OpenAIChatCompletionsEncodeStageOptions,
} from './stages/encode.ts';
import { parseOpenAIChatCompletionsStage } from './stages/parse.ts';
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
  openaiChatCompletionsHttpFacts,
  type ChatBodyPipeline,
} from '../common/facts.ts';
import {
  noViableCandidateFailure,
  openaiChatCompletionsServeFailureError,
} from '../common/lib/protocol-errors.ts';
import { createEnterBodyStage } from '../common/stages/enter-body.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ComposedPipeline, type Deferred } from '@floway-dev/pipeline';

export interface CreateOpenAIChatCompletionsHttpPipelineOptions {
  readonly body: ChatBodyPipeline<'openaiChatCompletions'> | (() => ChatBodyPipeline<'openaiChatCompletions'>);
  readonly encode?: OpenAIChatCompletionsEncodeStageOptions;
}

export const createOpenAIChatCompletionsHttpPipeline = (
  options: CreateOpenAIChatCompletionsHttpPipelineOptions,
): ComposedPipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices
> =>
  openaiChatCompletionsHttpFacts.compose(
    'chat:openai-chat-completions:http',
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
        parseOpenAIChatCompletionsStage,
        createOpenAIChatCompletionsEncodeStage(options.encode),
        createDiscoverCandidatesStage({ kind: 'chat' }),
        createResolveAffinityStage<'openaiChatCompletions'>({
          name: 'resolve-affinity:openai-chat-completions',
          filterCandidate: candidate => openaiChatCompletionsTargetPicker.canServe(candidate.model.endpoints),
          analyze: analyzeOpenAIChatCompletionsAffinity,
          onFailure: openaiChatCompletionsServeFailureError,
        }),
        openaiChatCompletionsAffinityEgressStage,
        createFailoverStage<'openaiChatCompletions'>({
          name: 'failover:openai-chat-completions',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            openaiChatCompletionsServeFailureError(noViableCandidateFailure(sawModel, requestedModel)),
        }),
      ],
      ending: createEnterBodyStage({
        name: 'enter-body:openai-chat-completions',
        op: 'openaiChatCompletions',
        preparePayload: async (payload, candidate, scope) => {
          const analysis = await analyzeOpenAIChatCompletionsAffinity(payload, scope.services.affinityCodec);
          const evaluation = analysis.evaluateCandidate(candidate);
          return evaluation.kind === 'accepted' ? evaluation.materialize() : payload;
        },
      }),
      targets: {
        body: options.body,
      },
    },
  );
