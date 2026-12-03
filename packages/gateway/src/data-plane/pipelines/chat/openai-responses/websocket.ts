import { materializeOpenAIResponsesAffinityForCandidate } from './lib/affinity.ts';
import { createOpenAIResponsesWsSession } from './lib/stateful-store.ts';
import { createCompleteResponseResourceStage } from './stages/complete-response-resource.ts';
import { openAIResponsesWebSocketStatefulSessionStage } from './stages/stateful-session.ts';
import type {
  SelectedCandidate,
  UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { stripAuthHeadersStage } from '../../common/stages/strip-auth-headers.ts';
import {
  openaiResponsesWebSocketFacts,
  type ChatBodyPipeline,
  type OpenAIResponsesWebSocketDelivery,
} from '../common/facts.ts';
import {
  noViableCandidateFailure,
  openaiResponsesServeFailureError,
} from '../common/lib/protocol-errors.ts';
import { createEnterBodyStage } from '../common/stages/enter-body.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type Entry } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export { createOpenAIResponsesWsSession };

export interface OpenAIResponsesWebSocketEntryInput {
  readonly 'http.headers': HttpHeaders;
  readonly 'serve.startedAt': number;
  readonly requestedModel: string;
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly delivery: OpenAIResponsesWebSocketDelivery;
  readonly 'ws.responseId': string;
}

export interface OpenAIResponsesWebSocketEntryOutput {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponses'>;
  readonly selectedCandidate?: SelectedCandidate;
  readonly usage?: Deferred<readonly UsageEntry[]>;
}

export type OpenAIResponsesWebSocketEntry = Entry<
  OpenAIResponsesWebSocketEntryInput,
  OpenAIResponsesWebSocketEntryOutput,
  GatewayServices
>;

export interface CreateOpenAIResponsesWebSocketEntryOptions {
  readonly body: ChatBodyPipeline<'openaiResponses'> | (() => ChatBodyPipeline<'openaiResponses'>);
}

export const createOpenAIResponsesWebSocketEntry = (
  options: CreateOpenAIResponsesWebSocketEntryOptions,
): OpenAIResponsesWebSocketEntry =>
  asEntry(
    openaiResponsesWebSocketFacts.compose(
      'chat:openai-responses:websocket',
      {
        entry: {
          'http.headers': required<HttpHeaders>(),
          'serve.startedAt': required<number>(),
          requestedModel: required<string>(),
          payload: required<CanonicalOpenAIResponsesPayload>(),
          delivery: required<OpenAIResponsesWebSocketDelivery>(),
          'ws.responseId': required<string>(),
        },
        exit: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
        stages: [
          stripAuthHeadersStage,
          createCompleteResponseResourceStage(openaiResponsesWebSocketFacts),
          createDiscoverCandidatesStage({ kind: 'chat' }),
          openAIResponsesWebSocketStatefulSessionStage,
          createFailoverStage<'openaiResponses'>({
            name: 'failover:openai-responses:ws',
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
    ),
  );
