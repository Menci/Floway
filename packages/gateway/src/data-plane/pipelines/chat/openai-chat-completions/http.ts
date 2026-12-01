import { openaiChatCompletionsAffinityOutput } from './stages/affinity-output.ts';
import { createBuildOpenAIChatCompletionsAttemptTargetsStage } from './stages/build-attempt-targets.ts';
import {
  createEncodeOpenAIChatCompletionsStage,
  encodeOpenAIChatCompletions,
  type EncodeOpenAIChatCompletionsOptions,
} from './stages/encode.ts';
import { parseOpenAIChatCompletions } from './stages/parse.ts';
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

const { compose } = chatFactsFor<'openaiChatCompletions'>();

const failoverOpenAIChatCompletions = createChatFailoverStage('openaiChatCompletions');
const enterOpenAIChatCompletionsBody = createEnterChatBodyStage('openaiChatCompletions');

export interface CreateOpenAIChatCompletionsHttpOptions extends EncodeOpenAIChatCompletionsOptions {
  readonly body: ChatBodyPipeline<'openaiChatCompletions'>;
  readonly plugins: readonly UpstreamPlugin[];
}

export const createOpenAIChatCompletionsHttp = (
  options: CreateOpenAIChatCompletionsHttpOptions,
): ChatHttpPipeline => compose('openaiChatCompletions.http', {
  entry: chatHttpEntrySlots(),
  exit: chatHttpExitSlots(),
  stages: [
    parseOpenAIChatCompletions,
    options.keepAliveIntervalMs !== undefined
      ? createEncodeOpenAIChatCompletionsStage({ keepAliveIntervalMs: options.keepAliveIntervalMs })
      : encodeOpenAIChatCompletions,
    discoverChatCandidates,
    createBuildOpenAIChatCompletionsAttemptTargetsStage(options.plugins),
    failoverOpenAIChatCompletions,
    openaiChatCompletionsAffinityOutput,
  ],
  ending: enterOpenAIChatCompletionsBody,
  targets: {
    body: options.body,
  },
});
