import { geminiGenerateContentAffinityOutput } from './stages/affinity-output.ts';
import { createBuildGeminiGenerateContentAttemptTargetsStage } from './stages/build-attempt-targets.ts';
import {
  createEncodeGeminiGenerateContentStage,
  encodeGeminiGenerateContent,
  type EncodeGeminiGenerateContentOptions,
} from './stages/encode.ts';
import { parseGeminiGenerateContent } from './stages/parse.ts';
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

const { compose } = chatFactsFor<'geminiGenerateContent'>();

const failoverGeminiGenerateContent = createChatFailoverStage('geminiGenerateContent');
const enterGeminiGenerateContentBody = createEnterChatBodyStage('geminiGenerateContent');

export interface CreateGeminiGenerateContentHttpOptions extends EncodeGeminiGenerateContentOptions {
  readonly body: ChatBodyPipeline<'geminiGenerateContent'>;
  readonly plugins: readonly UpstreamPlugin[];
}

export const createGeminiGenerateContentHttp = (
  options: CreateGeminiGenerateContentHttpOptions,
): ChatHttpPipeline => compose('geminiGenerateContent.http', {
  entry: chatHttpEntrySlots(),
  exit: chatHttpExitSlots(),
  stages: [
    parseGeminiGenerateContent,
    options.keepAliveIntervalMs !== undefined
      ? createEncodeGeminiGenerateContentStage({ keepAliveIntervalMs: options.keepAliveIntervalMs })
      : encodeGeminiGenerateContent,
    discoverChatCandidates,
    createBuildGeminiGenerateContentAttemptTargetsStage(options.plugins),
    failoverGeminiGenerateContent,
    geminiGenerateContentAffinityOutput,
  ],
  ending: enterGeminiGenerateContentBody,
  targets: {
    body: options.body,
  },
});
