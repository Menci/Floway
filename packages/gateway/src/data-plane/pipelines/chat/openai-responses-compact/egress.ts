import {
  openaiResponsesCompactSpace,
  type OpenAIResponsesCompactEgressPipeline,
} from './lib/facts.ts';
import { applyOpenAIResponsesCompactCollaboration } from './stages/apply-collaboration.ts';
import { normalizeOpenAIResponsesCompactRequest } from './stages/normalize-request.ts';
import { normalizeOpenAIResponsesCompactUsage } from './stages/normalize-usage.ts';
import { prepareOpenAIResponsesCompactHostedHistory } from './stages/prepare-hosted-history.ts';
import { prepareNativeOpenAIResponsesCompact } from './stages/prepare-native.ts';
import type { UsageObservation } from '../../common/facts.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import { tokenUsageFromBillableUsage, tokenUsageMeasurement } from '../../common/lib/telemetry/usage.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { storeUsage } from '../../common/stages/store-usage.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import { billableUsageFromOpenAIResponsesResult } from '../openai-responses/lib/usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPlugin,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export type {
  OpenAIResponsesCompactEgressEntry,
  OpenAIResponsesCompactEgressExit,
  OpenAIResponsesCompactEgressPipeline,
} from './lib/facts.ts';

const { compose } = openaiResponsesCompactSpace;

const measureOpenAIResponsesCompactPerformance = createMeasurePerformanceStage<'openaiResponsesCompact'>({
  name: 'openaiResponsesCompact.measure-performance',
  operation: 'chat',
});

const computeOpenAIResponsesCompactUsage = createComputeUsageStage<'openaiResponsesCompact'>({
  name: 'openaiResponsesCompact.compute-usage',
  result: result => {
    const billable = billableUsageFromOpenAIResponsesResult(result);
    return billable === null ? [] : [tokenUsageMeasurement(tokenUsageFromBillableUsage(billable))];
  },
});

export const createOpenAIResponsesCompactEgress = (
  plugins: readonly UpstreamPlugin[],
): OpenAIResponsesCompactEgressPipeline => {
  const targets = operationTargetsFor(plugins, 'openaiResponsesCompact');
  const entry = {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    aliasRules: optional<AliasRules>(),
    payload: required<CanonicalOpenAIResponsesCompactPayload>(),
  };
  const exit = {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
    usage: optional<Deferred<UsageObservation>>(),
  };
  const stages = [
    prepareNativeOpenAIResponsesCompact,
    applyOpenAIResponsesCompactCollaboration,
    prepareOpenAIResponsesCompactHostedHistory,
    measureOpenAIResponsesCompactPerformance,
    storeUsage,
    computeOpenAIResponsesCompactUsage,
    normalizeOpenAIResponsesCompactUsage,
    normalizeOpenAIResponsesCompactRequest,
  ];
  return Object.keys(targets).length > 0
    ? compose('openaiResponsesCompact.egress', {
        entry,
        exit,
        stages,
        ending: createDispatchProviderStage('openaiResponsesCompact'),
        targets,
      })
    : compose('openaiResponsesCompact.egress', {
        entry,
        exit,
        stages,
        ending: createUnsupportedProviderStage('openaiResponsesCompact'),
      });
};
