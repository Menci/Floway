import { disableOpenAIChatCompletionsForcedToolReasoning } from './stages/disable-reasoning-on-forced-tool-choice.ts';
import { includeOpenAIChatCompletionsUsage } from './stages/include-usage.ts';
import { normalizeOpenAIChatCompletionsEmptyToolsToolChoice } from './stages/normalize-empty-tools-tool-choice.ts';
import { routeOpenAIChatCompletions } from './stages/route.ts';
import { stripOpenAIChatCompletionsPromptCacheKey } from './stages/strip-prompt-cache-key.ts';
import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
  type ChatBodyPipeline,
  type ChatBodyTargets,
  type ChatEgressPipeline,
} from '../common/facts.ts';

const { compose } = chatFactsFor<'openaiChatCompletions'>();

export interface CreateOpenAIChatCompletionsBodyOptions {
  readonly egress: ChatEgressPipeline<'openaiChatCompletions'>;
  readonly targets: Omit<ChatBodyTargets, 'openaiChatCompletions'>;
}

export const createOpenAIChatCompletionsBody = (
  options: CreateOpenAIChatCompletionsBodyOptions,
): ChatBodyPipeline<'openaiChatCompletions'> => compose('openaiChatCompletions.body', {
  entry: chatBodyEntrySlots<'openaiChatCompletions'>(),
  exit: chatBodyExitSlots<'openaiChatCompletions'>(),
  stages: [
    includeOpenAIChatCompletionsUsage,
    disableOpenAIChatCompletionsForcedToolReasoning,
    normalizeOpenAIChatCompletionsEmptyToolsToolChoice,
    stripOpenAIChatCompletionsPromptCacheKey,
  ],
  ending: routeOpenAIChatCompletions,
  targets: {
    native: options.egress,
    anthropicMessages: options.targets.anthropicMessages,
    openaiResponses: options.targets.openaiResponses,
    geminiGenerateContent: options.targets.geminiGenerateContent,
  },
});
