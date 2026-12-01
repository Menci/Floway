import { openAIResponsesFailureEvents } from './lib/stream-error.ts';
import { billableUsageFromOpenAIResponsesEvent } from './lib/usage.ts';
import { applyOpenAIResponsesAliasRules } from './stages/apply-alias-rules.ts';
import { forceOpenAIResponsesStoreFalse } from './stages/force-store-false.ts';
import { normalizeOpenAIResponsesExclusiveCachedTokens } from './stages/normalize-exclusive-cached-tokens.ts';
import { applyOpenAIResponsesRoleCompatibility } from './stages/rewrite-roles.ts';
import { stripOpenAIResponsesPromptCacheKey } from './stages/strip-prompt-cache-key.ts';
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
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = chatFactsFor<'openaiResponses'>();

const isOpenAIResponsesInBandErrorEvent = (event: OpenAIResponsesStreamEventEx): boolean =>
  event.type === 'error'
  || event.type === 'response.failed'
  || (event.type === 'response.incomplete' && event.response.error !== null);

const measureOpenAIResponsesPerformance = createMeasurePerformanceStage<'openaiResponses'>({
  name: 'openaiResponses.measure-performance',
  operation: 'chat',
  isFirstOutput: event => firstOutputTokenSignal(eventFrame(event), 'openaiResponses') !== null,
  isInBandErrorEvent: isOpenAIResponsesInBandErrorEvent,
});

const computeOpenAIResponsesUsage = createComputeUsageStage<'openaiResponses'>({
  name: 'openaiResponses.compute-usage',
  stream: chatUsageReader(
    () => billableUsageFromOpenAIResponsesEvent,
    event => event.type === 'response.completed',
    error => openAIResponsesFailureEvents(error).failed,
    isOpenAIResponsesInBandErrorEvent,
  ),
});

export const createOpenAIResponsesEgress = (
  plugins: readonly UpstreamPlugin[],
): ChatEgressPipeline<'openaiResponses'> => {
  const targets = operationTargetsFor(plugins, 'openaiResponses');
  const entry = chatEgressEntrySlots<'openaiResponses'>();
  const exit = chatEgressExitSlots<'openaiResponses'>();
  const stages = [
    measureOpenAIResponsesPerformance,
    storeUsage,
    computeOpenAIResponsesUsage,
    normalizeOpenAIResponsesExclusiveCachedTokens,
    applyOpenAIResponsesRoleCompatibility,
    stripOpenAIResponsesPromptCacheKey,
    forceOpenAIResponsesStoreFalse,
    applyOpenAIResponsesAliasRules,
  ];
  return Object.keys(targets).length > 0
    ? compose('openaiResponses.egress', {
        entry,
        exit,
        stages,
        ending: createDispatchProviderStage('openaiResponses'),
        targets,
      })
    : compose('openaiResponses.egress', {
        entry,
        exit,
        stages,
        ending: createUnsupportedProviderStage('openaiResponses'),
      });
};
