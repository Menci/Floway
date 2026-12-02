import { createOpenAIResponsesWsSession } from './lib/stateful-store.ts';
import { createCompleteResponseResourceStage } from './stages/complete-response-resource.ts';
import { enterOpenAIResponsesBodyStage } from './stages/enter-body.ts';
import { projectOpenAIResponsesAffinityStage } from './stages/project-affinity.ts';
import { requireOpenAIResponsesWsSessionStage } from './stages/require-ws-session.ts';
import { openAIResponsesStatefulSessionStage } from './stages/stateful-session.ts';
import type { OpenAIResponsesWebSocketEntry } from '../../../websocket/serve-openai-responses-ws.ts';
import type {
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../common/facts.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createResolveCandidatesStage } from '../../common/stages/resolve-candidates.ts';
import { stripAuthHeadersStage } from '../../common/stages/strip-auth-headers.ts';
import {
  chatOperationFacts,
  type ChatBodyPipeline,
  type OpenAIResponsesWebSocketDelivery,
  type OpenAIResponsesWsSession,
} from '../common/facts.ts';
import {
  noViableCandidateFailure,
  openaiResponsesServeFailureError,
} from '../common/lib/protocol-errors.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export { createOpenAIResponsesWsSession };

export interface CreateOpenAIResponsesWebSocketEntryOptions {
  readonly body: ChatBodyPipeline<'openaiResponses'> | (() => ChatBodyPipeline<'openaiResponses'>);
}

export const createOpenAIResponsesWebSocketEntry = (
  options: CreateOpenAIResponsesWebSocketEntryOptions,
): OpenAIResponsesWebSocketEntry =>
  asEntry(
    chatOperationFacts<'openaiResponses', OpenAIResponsesWebSocketDelivery>().compose(
      'chat:openai-responses:websocket',
      {
        entry: {
          'http.headers': required<HttpHeaders>(),
          'serve.startedAt': required<number>(),
          auth: required<GatewayAuth>(),
          requestedModel: required<string>(),
          payload: required<CanonicalOpenAIResponsesPayload>(),
          delivery: required<OpenAIResponsesWebSocketDelivery>(),
          'ws.responseId': required<string>(),
          'ws.session': required<OpenAIResponsesWsSession>(),
        },
        exit: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
        stages: [
          stripAuthHeadersStage,
          requireOpenAIResponsesWsSessionStage,
          createCompleteResponseResourceStage<OpenAIResponsesWebSocketDelivery>(),
          createResolveCandidatesStage({ kind: 'chat' }),
          openAIResponsesStatefulSessionStage,
          createFailoverStage<'openaiResponses'>({
            name: 'failover:openai-responses:ws',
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
    ),
  );
