import {
  createOpenAIResponsesCompactEgress,
  type OpenAIResponsesCompactEgressPipeline,
} from './egress.ts';
import { openaiResponsesCompactSpace } from './lib/facts.ts';
import { wrapOpenAIResponsesCompactAffinity } from './stages/affinity-output.ts';
import { createBuildOpenAIResponsesCompactTargetsStage } from './stages/build-targets.ts';
import { openAIResponsesCompactClientOutput } from './stages/client-output.ts';
import { encodeOpenAIResponsesCompact } from './stages/encode.ts';
import { failoverOpenAIResponsesCompact } from './stages/failover.ts';
import { parseOpenAIResponsesCompact } from './stages/parse.ts';
import { createRouteOpenAIResponsesCompactStage } from './stages/route.ts';
import {
  chatHttpEntrySlots,
  chatHttpExitSlots,
  type ChatBodyPipeline,
  type ChatHttpPipeline,
} from '../common/facts.ts';
import { discoverChatCandidates } from '../common/stages/discover-chat-candidates.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = openaiResponsesCompactSpace;

export interface CreateOpenAIResponsesCompactHttpOptions {
  readonly egress?: OpenAIResponsesCompactEgressPipeline;
  readonly generate: ChatBodyPipeline<'openaiResponses'>;
  readonly plugins: readonly UpstreamPlugin[];
}

export const createOpenAIResponsesCompactHttp = (
  options: CreateOpenAIResponsesCompactHttpOptions,
): ChatHttpPipeline => compose('openaiResponsesCompact.http', {
  entry: chatHttpEntrySlots(),
  exit: chatHttpExitSlots(),
  stages: [
    parseOpenAIResponsesCompact,
    encodeOpenAIResponsesCompact,
    openAIResponsesCompactClientOutput,
    discoverChatCandidates,
    createBuildOpenAIResponsesCompactTargetsStage(options.plugins),
    failoverOpenAIResponsesCompact,
    wrapOpenAIResponsesCompactAffinity,
  ],
  ending: createRouteOpenAIResponsesCompactStage(options.plugins),
  targets: {
    compact: options.egress ?? createOpenAIResponsesCompactEgress(options.plugins),
    generate: options.generate,
  },
});
