import { anthropicMessagesAffinityOutput } from './stages/affinity-output.ts';
import { createBuildAnthropicMessagesAttemptTargetsStage } from './stages/build-attempt-targets.ts';
import {
  createEncodeAnthropicMessagesStage,
  encodeAnthropicMessages,
  type EncodeAnthropicMessagesOptions,
} from './stages/encode.ts';
import { parseAnthropicMessages } from './stages/parse.ts';
import { serializeAnthropicMessagesItems } from './stages/serialize-stream-items.ts';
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

const { compose } = chatFactsFor<'anthropicMessages'>();

const failoverAnthropicMessages = createChatFailoverStage('anthropicMessages');
const enterAnthropicMessagesBody = createEnterChatBodyStage('anthropicMessages');

export interface CreateAnthropicMessagesHttpOptions extends EncodeAnthropicMessagesOptions {
  readonly body: ChatBodyPipeline<'anthropicMessages'>;
  readonly plugins: readonly UpstreamPlugin[];
}

export const createAnthropicMessagesHttp = (
  options: CreateAnthropicMessagesHttpOptions,
): ChatHttpPipeline => compose('anthropicMessages.http', {
  entry: chatHttpEntrySlots(),
  exit: chatHttpExitSlots(),
  stages: [
    parseAnthropicMessages,
    options.keepAliveIntervalMs !== undefined
      ? createEncodeAnthropicMessagesStage({ keepAliveIntervalMs: options.keepAliveIntervalMs })
      : encodeAnthropicMessages,
    discoverChatCandidates,
    createBuildAnthropicMessagesAttemptTargetsStage(options.plugins),
    failoverAnthropicMessages,
    serializeAnthropicMessagesItems,
    anthropicMessagesAffinityOutput,
  ],
  ending: enterAnthropicMessagesBody,
  targets: {
    body: options.body,
  },
});
