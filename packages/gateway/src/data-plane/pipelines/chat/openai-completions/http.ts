import {
  createOpenAICompletionsEgressPipeline,
  type OpenAICompletionsEgressPipeline,
} from './egress.ts';
import {
  createOpenAICompletionsEncodeStage,
  type OpenAICompletionsEncodeStageOptions,
} from './stages/encode.ts';
import { parseOpenAICompletionsStage } from './stages/parse.ts';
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
import { createEnterEgressStage } from '../../common/stages/enter-egress.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveCandidatesStage } from '../../common/stages/resolve-candidates.ts';
import {
  chatOperationFacts,
  type OpenAICompletionsDelivery,
} from '../common/facts.ts';
import { openaiLocalProtocolError } from '../common/lib/protocol-errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export interface CreateOpenAICompletionsHttpPipelineOptions {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly egress?: OpenAICompletionsEgressPipeline | (() => OpenAICompletionsEgressPipeline);
  readonly encode?: OpenAICompletionsEncodeStageOptions;
}

export const createOpenAICompletionsHttpPipeline = (
  options: CreateOpenAICompletionsHttpPipelineOptions,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> => {
  const egress = options.egress ?? createOpenAICompletionsEgressPipeline(options.plugins);

  return chatOperationFacts<'openaiCompletions', OpenAICompletionsDelivery>().compose(
    'chat:openai-completions:http',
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
        parseOpenAICompletionsStage,
        createOpenAICompletionsEncodeStage(options.encode),
        createResolveCandidatesStage({
          kind: 'chat',
          filter: candidate => candidate.model.endpoints.openaiCompletions !== undefined,
        }),
        createFailoverStage<'openaiCompletions'>({
          name: 'failover:openai-completions',
          onEmptyCandidates: ({ requestedModel, sawModel }) => (
            sawModel
              ? openaiLocalProtocolError(400, `Model ${requestedModel} does not support the /completions endpoint.`)
              : openaiLocalProtocolError(404, `Model ${requestedModel} is not available on any configured upstream.`)
          ),
        }),
      ],
      ending: createEnterEgressStage<'openaiCompletions'>('enter-egress:openai-completions'),
      targets: {
        egress,
      },
    },
  );
};
