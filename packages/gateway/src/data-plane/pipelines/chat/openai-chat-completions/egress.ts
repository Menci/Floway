import { billableUsageFromOpenAIChatCompletionsEvent } from './lib/usage.ts';
import { applyOpenAIChatCompletionsAliasRules } from './stages/apply-alias-rules.ts';
import { normalizeOpenAIChatCompletionsExclusiveCachedTokens } from './stages/normalize-exclusive-cached-tokens.ts';
import { normalizeOpenAIChatCompletionsUsageChunks } from './stages/normalize-usage-chunks.ts';
import { rewriteOpenAIChatCompletionsRoles } from './stages/rewrite-roles.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { storeUsage } from '../../common/stages/store-usage.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import {
  chatEgressEntrySlots,
  chatEgressExitSlots,
  chatFactsFor,
  type ChatEgressPipeline,
} from '../common/facts.ts';
import { firstOutputTokenSignal } from '../common/lib/first-output-token.ts';
import { chatUsageReader } from '../common/lib/usage-reader.ts';
import { eventFrame } from '@floway-dev/protocols/common';
import { openaiChatCompletionsErrorPayloadMessage } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = chatFactsFor<'openaiChatCompletions'>();

const measureOpenAIChatCompletionsPerformance = createMeasurePerformanceStage<'openaiChatCompletions'>({
  name: 'openaiChatCompletions.measure-performance',
  operation: 'chat',
  isFirstOutput: event => firstOutputTokenSignal(eventFrame(event), 'openaiChatCompletions') !== null,
  isInBandErrorEvent: event => openaiChatCompletionsErrorPayloadMessage(event) !== null,
});

const computeOpenAIChatCompletionsUsage = createComputeUsageStage<'openaiChatCompletions'>({
  name: 'openaiChatCompletions.compute-usage',
  stream: chatUsageReader(
    () => billableUsageFromOpenAIChatCompletionsEvent,
    () => false,
    undefined,
    event => openaiChatCompletionsErrorPayloadMessage(event) !== null,
  ),
});

const dispatchOpenAIChatCompletions = createDispatchProviderStage('openaiChatCompletions');
const unsupportedOpenAIChatCompletions = createUnsupportedProviderStage('openaiChatCompletions');

export const createOpenAIChatCompletionsEgress = (
  plugins: readonly UpstreamPlugin[],
): ChatEgressPipeline<'openaiChatCompletions'> => {
  const targets = operationTargetsFor(plugins, 'openaiChatCompletions');
  const entry = chatEgressEntrySlots<'openaiChatCompletions'>();
  const exit = chatEgressExitSlots<'openaiChatCompletions'>();
  const stages = [
    measureOpenAIChatCompletionsPerformance,
    storeUsage,
    computeOpenAIChatCompletionsUsage,
    normalizeOpenAIChatCompletionsUsageChunks,
    normalizeOpenAIChatCompletionsExclusiveCachedTokens,
    rewriteOpenAIChatCompletionsRoles,
    applyOpenAIChatCompletionsAliasRules,
  ];
  return Object.keys(targets).length > 0
    ? compose('openaiChatCompletions.egress', {
        entry,
        exit,
        stages,
        ending: dispatchOpenAIChatCompletions,
        targets,
      })
    : compose('openaiChatCompletions.egress', {
        entry,
        exit,
        stages,
        ending: unsupportedOpenAIChatCompletions,
      });
};
