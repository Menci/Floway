import { openaiResponsesAffinityOutput } from './stages/affinity-output.ts';
import { createBuildOpenAIResponsesAttemptTargetsStage } from './stages/build-attempt-targets.ts';
import { openAIResponsesHttpClientOutput } from './stages/client-output.ts';
import {
  createEncodeOpenAIResponsesStage,
  encodeOpenAIResponses,
  type EncodeOpenAIResponsesOptions,
} from './stages/encode.ts';
import { parseOpenAIResponses } from './stages/parse.ts';
import { serializeOpenAIResponsesItems } from './stages/serialize-stream-items.ts';
import { prepareOpenAIResponsesStatefulInput } from './stages/stateful-input.ts';
import {
  chatFactsFor,
  chatHttpEntrySlots,
  chatHttpExitSlots,
  type ChatBodyPipeline,
  type ChatHttpPipeline,
} from '../common/facts.ts';
import { createChatFailoverStage } from '../common/stages/chat-failover.ts';
import { discoverChatCandidates } from '../common/stages/discover-chat-candidates.ts';
import { createEnterChatBodyStage } from '../common/stages/enter-body.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = chatFactsFor<'openaiResponses'>();

const failoverOpenAIResponses = createChatFailoverStage('openaiResponses');
const enterOpenAIResponsesBody = createEnterChatBodyStage('openaiResponses');

export interface CreateOpenAIResponsesHttpOptions extends EncodeOpenAIResponsesOptions {
  readonly body: ChatBodyPipeline<'openaiResponses'>;
  readonly plugins: readonly UpstreamPlugin[];
}

export const createOpenAIResponsesHttp = (
  options: CreateOpenAIResponsesHttpOptions,
): ChatHttpPipeline => compose('openaiResponses.http', {
  entry: chatHttpEntrySlots(),
  exit: chatHttpExitSlots(),
  stages: [
    parseOpenAIResponses,
    options.keepAliveIntervalMs !== undefined
      ? createEncodeOpenAIResponsesStage({ keepAliveIntervalMs: options.keepAliveIntervalMs })
      : encodeOpenAIResponses,
    openAIResponsesHttpClientOutput,
    prepareOpenAIResponsesStatefulInput,
    discoverChatCandidates,
    createBuildOpenAIResponsesAttemptTargetsStage(options.plugins),
    failoverOpenAIResponses,
    serializeOpenAIResponsesItems,
    openaiResponsesAffinityOutput,
  ],
  ending: enterOpenAIResponsesBody,
  targets: {
    body: options.body,
  },
});
