import { applyGeminiGenerateContentAliasRules } from './stages/apply-alias-rules.ts';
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
import {
  billableUsageFromGeminiGenerateContentEvent,
  isGeminiGenerateContentErrorEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = chatFactsFor<'geminiGenerateContent'>();

const measureGeminiGenerateContentPerformance = createMeasurePerformanceStage<'geminiGenerateContent'>({
  name: 'geminiGenerateContent.measure-performance',
  operation: 'chat',
  isFirstOutput: event => firstOutputTokenSignal(eventFrame(event), 'geminiGenerateContent') !== null,
  isInBandErrorEvent: event => isGeminiGenerateContentErrorEvent(event),
});

const computeGeminiGenerateContentUsage = createComputeUsageStage<'geminiGenerateContent'>({
  name: 'geminiGenerateContent.compute-usage',
  stream: chatUsageReader(
    () => billableUsageFromGeminiGenerateContentEvent,
    () => false,
    undefined,
    event => isGeminiGenerateContentErrorEvent(event),
  ),
});

const dispatchGeminiGenerateContent = createDispatchProviderStage('geminiGenerateContent');
const unsupportedGeminiGenerateContent = createUnsupportedProviderStage('geminiGenerateContent');

export const createGeminiGenerateContentEgress = (
  plugins: readonly UpstreamPlugin[],
): ChatEgressPipeline<'geminiGenerateContent'> => {
  const targets = operationTargetsFor(plugins, 'geminiGenerateContent');
  const entry = chatEgressEntrySlots<'geminiGenerateContent'>();
  const exit = chatEgressExitSlots<'geminiGenerateContent'>();
  const stages = [
    measureGeminiGenerateContentPerformance,
    storeUsage,
    computeGeminiGenerateContentUsage,
    applyGeminiGenerateContentAliasRules,
  ];
  return Object.keys(targets).length > 0
    ? compose('geminiGenerateContent.egress', {
        entry,
        exit,
        stages,
        ending: dispatchGeminiGenerateContent,
        targets,
      })
    : compose('geminiGenerateContent.egress', {
        entry,
        exit,
        stages,
        ending: unsupportedGeminiGenerateContent,
      });
};
