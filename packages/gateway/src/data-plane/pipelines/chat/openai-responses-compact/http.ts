import { createOpenAIResponsesCompactEgressPipeline } from './egress.ts';
import { dispatchOpenAIResponsesCompactStage } from './stages/dispatch-compact.ts';
import { encodeOpenAIResponsesCompactHttpStage } from './stages/encode-http.ts';
import { parseOpenAIResponsesCompactHttpStage } from './stages/parse-http.ts';
import { projectOpenAIResponsesCompactAffinityStage } from './stages/project-affinity.ts';
import { openAIResponsesCompactStatefulSessionStage } from './stages/stateful-session.ts';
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
  type OpenAIResponsesCompactDelivery,
} from '../common/facts.ts';
import {
  noViableCandidateFailure,
  openaiResponsesServeFailureError,
} from '../common/lib/protocol-errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export interface CreateOpenAIResponsesCompactHttpPipelineOptions {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly generate: ChatBodyPipeline<'openaiResponses'> | (() => ChatBodyPipeline<'openaiResponses'>);
}

export const createOpenAIResponsesCompactHttpPipeline = (
  options: CreateOpenAIResponsesCompactHttpPipelineOptions,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> => {
  const egress = createOpenAIResponsesCompactEgressPipeline(options.plugins);

  return chatOperationFacts<'openaiResponsesCompact', OpenAIResponsesCompactDelivery>().compose(
    'chat:openai-responses-compact:http',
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
        parseOpenAIResponsesCompactHttpStage,
        encodeOpenAIResponsesCompactHttpStage,
        createResolveCandidatesStage({ kind: 'chat' }),
        openAIResponsesCompactStatefulSessionStage,
        createFailoverStage<'openaiResponsesCompact'>({
          name: 'failover:openai-responses-compact',
          onEmptyCandidates: ({ requestedModel, sawModel }) =>
            openaiResponsesServeFailureError(noViableCandidateFailure(sawModel, requestedModel)),
        }),
        projectOpenAIResponsesCompactAffinityStage,
      ],
      ending: dispatchOpenAIResponsesCompactStage,
      targets: {
        native: egress,
        generate: options.generate,
      },
    },
  );
};
