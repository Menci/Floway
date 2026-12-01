import { createAnthropicMessagesBillableUsageReader } from './lib/usage.ts';
import { applyAnthropicMessagesAliasRules } from './stages/apply-alias-rules.ts';
import { rewriteAnthropicMessagesRoles } from './stages/rewrite-roles.ts';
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
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = chatFactsFor<'anthropicMessages'>();

const measureAnthropicMessagesPerformance = createMeasurePerformanceStage<'anthropicMessages'>({
  name: 'anthropicMessages.measure-performance',
  operation: 'chat',
  isFirstOutput: event => firstOutputTokenSignal(eventFrame(event), 'anthropicMessages') !== null,
  isInBandErrorEvent: event => event.type === 'error',
});

const computeAnthropicMessagesUsage = createComputeUsageStage<'anthropicMessages'>({
  name: 'anthropicMessages.compute-usage',
  stream: chatUsageReader(
    createAnthropicMessagesBillableUsageReader,
    event => event.type === 'message_stop',
    undefined,
    event => event.type === 'error',
  ),
});

const dispatchAnthropicMessages = createDispatchProviderStage('anthropicMessages');
const unsupportedAnthropicMessages = createUnsupportedProviderStage('anthropicMessages');

export const createAnthropicMessagesEgress = (
  plugins: readonly UpstreamPlugin[],
): ChatEgressPipeline<'anthropicMessages'> => {
  const targets = operationTargetsFor(plugins, 'anthropicMessages');
  const entry = chatEgressEntrySlots<'anthropicMessages'>();
  const exit = chatEgressExitSlots<'anthropicMessages'>();
  const stages = [
    measureAnthropicMessagesPerformance,
    storeUsage,
    computeAnthropicMessagesUsage,
    rewriteAnthropicMessagesRoles,
    applyAnthropicMessagesAliasRules,
  ];
  return Object.keys(targets).length > 0
    ? compose('anthropicMessages.egress', {
        entry,
        exit,
        stages,
        ending: dispatchAnthropicMessages,
        targets,
      })
    : compose('anthropicMessages.egress', {
        entry,
        exit,
        stages,
        ending: unsupportedAnthropicMessages,
      });
};
