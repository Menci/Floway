import { routeGeminiGenerateContent } from './stages/route.ts';
import { stripGeminiGenerateContentSafetySettings } from './stages/strip-safety-settings.ts';
import { stripGeminiGenerateContentUnsupportedPartFields } from './stages/strip-unsupported-part-fields.ts';
import { stripGeminiGenerateContentUnsupportedTools } from './stages/strip-unsupported-tools.ts';
import { suppressGeminiGenerateContentThoughtParts } from './stages/suppress-thought-parts.ts';
import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
  type ChatBodyPipeline,
  type ChatBodyTargets,
  type ChatEgressPipeline,
} from '../common/facts.ts';

const { compose } = chatFactsFor<'geminiGenerateContent'>();

export interface CreateGeminiGenerateContentBodyOptions {
  readonly egress: ChatEgressPipeline<'geminiGenerateContent'>;
  readonly targets: Omit<ChatBodyTargets, 'geminiGenerateContent'>;
}

export const createGeminiGenerateContentBody = (
  options: CreateGeminiGenerateContentBodyOptions,
): ChatBodyPipeline<'geminiGenerateContent'> => compose('geminiGenerateContent.body', {
  entry: chatBodyEntrySlots<'geminiGenerateContent'>(),
  exit: chatBodyExitSlots<'geminiGenerateContent'>(),
  stages: [
    stripGeminiGenerateContentUnsupportedPartFields,
    stripGeminiGenerateContentUnsupportedTools,
    stripGeminiGenerateContentSafetySettings,
    suppressGeminiGenerateContentThoughtParts,
  ],
  ending: routeGeminiGenerateContent,
  targets: {
    native: options.egress,
    openaiChatCompletions: options.targets.openaiChatCompletions,
    anthropicMessages: options.targets.anthropicMessages,
    openaiResponses: options.targets.openaiResponses,
  },
});
