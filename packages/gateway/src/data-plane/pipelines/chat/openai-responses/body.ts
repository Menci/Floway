import type { OpenAIResponsesSubRequestEntries } from './lib/facts.ts';
import { applyOpenAIResponsesCollaboration } from './stages/apply-collaboration.ts';
import { compactOpenAIResponsesHistory } from './stages/compact-history.ts';
import { disableOpenAIResponsesReasoningOnForcedToolChoice } from './stages/disable-reasoning-on-forced-tool-choice.ts';
import { createOpenAIResponsesHostedToolsStage } from './stages/hosted-tools.ts';
import { lowerOpenAIResponsesAgentMessage } from './stages/lower-agent-message.ts';
import { lowerOpenAIResponsesStandaloneToolOutput } from './stages/lower-standalone-tool-output.ts';
import { normalizeOpenAIResponsesAssistantInput } from './stages/normalize-assistant-input.ts';
import { normalizeOpenAIResponsesEmptyToolsToolChoice } from './stages/normalize-empty-tools-tool-choice.ts';
import { nullOpenAIResponsesUnresolvedFunctionCallNamespace } from './stages/null-unresolved-function-call-namespace.ts';
import { routeOpenAIResponses } from './stages/route.ts';
import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
  type ChatBodyPipeline,
  type ChatBodyTargets,
  type ChatEgressPipeline,
} from '../common/facts.ts';

export type { OpenAIResponsesSubRequestEntries } from './lib/facts.ts';

const { compose } = chatFactsFor<'openaiResponses'>();

export interface CreateOpenAIResponsesBodyOptions {
  readonly egress: ChatEgressPipeline<'openaiResponses'>;
  readonly targets: Omit<ChatBodyTargets, 'openaiResponses'>;
  readonly subRequests: OpenAIResponsesSubRequestEntries;
}

export const createOpenAIResponsesBody = (
  options: CreateOpenAIResponsesBodyOptions,
): ChatBodyPipeline<'openaiResponses'> => compose('openaiResponses.body', {
  entry: chatBodyEntrySlots<'openaiResponses'>(),
  exit: chatBodyExitSlots<'openaiResponses'>(),
  stages: [
    normalizeOpenAIResponsesAssistantInput,
    lowerOpenAIResponsesAgentMessage,
    lowerOpenAIResponsesStandaloneToolOutput,
    compactOpenAIResponsesHistory,
    applyOpenAIResponsesCollaboration,
    createOpenAIResponsesHostedToolsStage(options.subRequests),
    nullOpenAIResponsesUnresolvedFunctionCallNamespace,
    disableOpenAIResponsesReasoningOnForcedToolChoice,
    normalizeOpenAIResponsesEmptyToolsToolChoice,
  ],
  ending: routeOpenAIResponses,
  targets: {
    native: options.egress,
    anthropicMessages: options.targets.anthropicMessages,
    openaiChatCompletions: options.targets.openaiChatCompletions,
    geminiGenerateContent: options.targets.geminiGenerateContent,
  },
});
