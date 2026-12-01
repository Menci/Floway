import {
  openaiResponsesFacts,
  type OpenAIResponsesWebSocketEntry,
} from './lib/facts.ts';
import { openaiResponsesAffinityOutput } from './stages/affinity-output.ts';
import { answerOpenAIResponsesWebSocketWarmup } from './stages/answer-websocket-warmup.ts';
import { createBuildOpenAIResponsesAttemptTargetsStage } from './stages/build-attempt-targets.ts';
import { openAIResponsesWebSocketClientOutput } from './stages/client-output-websocket.ts';
import { encodeOpenAIResponsesWebSocket } from './stages/encode-websocket.ts';
import { parseOpenAIResponsesWebSocket } from './stages/parse-websocket.ts';
import { serializeOpenAIResponsesItems } from './stages/serialize-stream-items.ts';
import { prepareOpenAIResponsesStatefulInput } from './stages/stateful-input.ts';
import type { SelectedCandidate, UsageObservation } from '../../common/facts.ts';
import { stripAuthenticationHeaders } from '../../common/stages/strip-auth-headers.ts';
import type { ChatBodyPipeline } from '../common/facts.ts';
import { createChatFailoverStage } from '../common/stages/chat-failover.ts';
import { discoverChatCandidates } from '../common/stages/discover-chat-candidates.ts';
import { createEnterChatBodyStage } from '../common/stages/enter-body.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export type {
  OpenAIResponsesWebSocketEntry,
  OpenAIResponsesWebSocketEntryFacts,
  OpenAIResponsesWebSocketExitFacts,
} from './lib/facts.ts';
export { OpenAIResponsesInterruption } from './lib/interruption.ts';

const { compose } = openaiResponsesFacts;

const failoverOpenAIResponses = createChatFailoverStage('openaiResponses');
const enterOpenAIResponsesBody = createEnterChatBodyStage('openaiResponses');

export interface CreateOpenAIResponsesWebSocketOptions {
  readonly body: ChatBodyPipeline<'openaiResponses'>;
  readonly plugins: readonly UpstreamPlugin[];
}

export const createOpenAIResponsesWebSocketEntry = (
  options: CreateOpenAIResponsesWebSocketOptions,
): OpenAIResponsesWebSocketEntry => asEntry(compose('openaiResponses.websocket', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    'serve.startedAt': required<number>(),
    'ws.message': required<JsonObject>(),
    'ws.responseId': optional<string>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    usage: optional<Deferred<UsageObservation>>(),
    candidate: optional<SelectedCandidate>(),
  },
  stages: [
    stripAuthenticationHeaders,
    parseOpenAIResponsesWebSocket,
    encodeOpenAIResponsesWebSocket,
    openAIResponsesWebSocketClientOutput,
    prepareOpenAIResponsesStatefulInput,
    discoverChatCandidates,
    createBuildOpenAIResponsesAttemptTargetsStage(options.plugins),
    failoverOpenAIResponses,
    serializeOpenAIResponsesItems,
    openaiResponsesAffinityOutput,
    answerOpenAIResponsesWebSocketWarmup,
  ],
  ending: enterOpenAIResponsesBody,
  targets: {
    body: options.body,
  },
}));
