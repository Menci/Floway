import { anthropicMessagesCountTokensSpace } from './lib/facts.ts';
import { prepareAnthropicMessagesCountTokens } from './stages/prepare.ts';
import type { UsageObservation } from '../../common/facts.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { AnthropicMessagesCountTokensPayload } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPlugin,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface AnthropicMessagesCountTokensEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly aliasRules?: AliasRules;
  readonly payload: AnthropicMessagesCountTokensPayload;
}

export interface AnthropicMessagesCountTokensEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'anthropicMessagesCountTokens'>;
  readonly usage?: Deferred<UsageObservation>;
}

const { compose } = anthropicMessagesCountTokensSpace;

export const createAnthropicMessagesCountTokensEgressPipeline = (
  plugins: readonly UpstreamPlugin[],
): Pipeline<
  AnthropicMessagesCountTokensEgressEntry,
  AnthropicMessagesCountTokensEgressExit,
  GatewayServices
> => {
  const targets = operationTargetsFor(plugins, 'anthropicMessagesCountTokens');
  const stages = [
    prepareAnthropicMessagesCountTokens,
    createMeasurePerformanceStage<'anthropicMessagesCountTokens'>({
      name: 'anthropicMessagesCountTokens.measure-performance',
      operation: 'chat',
    }),
    createComputeUsageStage<'anthropicMessagesCountTokens'>({
      name: 'anthropicMessagesCountTokens.compute-usage',
      emptyBillable: true,
    }),
  ];
  const entry = {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    aliasRules: optional<AliasRules>(),
    payload: required<AnthropicMessagesCountTokensPayload>(),
  };
  const exit = {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
    usage: optional<Deferred<UsageObservation>>(),
  };
  return Object.keys(targets).length > 0
    ? compose('anthropicMessagesCountTokens.egress', {
        entry,
        exit,
        stages,
        ending: createDispatchProviderStage('anthropicMessagesCountTokens'),
        targets,
      })
    : compose('anthropicMessagesCountTokens.egress', {
        entry,
        exit,
        stages,
        ending: createUnsupportedProviderStage('anthropicMessagesCountTokens'),
      });
};
