import { answerClaudeCodeProbe } from './stages/answer-claude-code-probe.ts';
import { disableAnthropicMessagesForcedToolReasoning } from './stages/disable-reasoning-on-forced-tool-choice.ts';
import { createAnthropicMessagesHostedToolsStage } from './stages/hosted-tools.ts';
import { normalizeAnthropicMessagesEmptyToolsToolChoice } from './stages/normalize-empty-tools-tool-choice.ts';
import { routeAnthropicMessages } from './stages/route.ts';
import { stripAnthropicMessagesBilling } from './stages/strip-billing-attribution.ts';
import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
  type ChatBodyPipeline,
  type ChatBodyTargets,
  type ChatEgressPipeline,
  type ChatSearchSubRequestEntries,
} from '../common/facts.ts';

const { compose } = chatFactsFor<'anthropicMessages'>();

export interface CreateAnthropicMessagesBodyOptions {
  readonly egress: ChatEgressPipeline<'anthropicMessages'>;
  readonly targets: Omit<ChatBodyTargets, 'anthropicMessages'>;
  readonly search: Pick<ChatSearchSubRequestEntries, 'localWebSearch'>;
}

export const createAnthropicMessagesBody = (
  options: CreateAnthropicMessagesBodyOptions,
): ChatBodyPipeline<'anthropicMessages'> => compose('anthropicMessages.body', {
  entry: chatBodyEntrySlots<'anthropicMessages'>(),
  exit: chatBodyExitSlots<'anthropicMessages'>(),
  stages: [
    answerClaudeCodeProbe,
    createAnthropicMessagesHostedToolsStage(options.search),
    stripAnthropicMessagesBilling,
    disableAnthropicMessagesForcedToolReasoning,
    normalizeAnthropicMessagesEmptyToolsToolChoice,
  ],
  ending: routeAnthropicMessages,
  targets: {
    native: options.egress,
    openaiResponses: options.targets.openaiResponses,
    openaiChatCompletions: options.targets.openaiChatCompletions,
    geminiGenerateContent: options.targets.geminiGenerateContent,
  },
});
