import { computeOpenAIResponsesCompactUsageStage } from './stages/compute-usage.ts';
import { shapeOpenAIResponsesCompactEgressRequestStage } from './stages/shape-egress-request.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import { normalizeOpenAIResponsesResultUsage } from '../../common/lib/usage.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import { createNormalizeOpenAIUsageStage } from '../common/stages/normalize-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface OpenAIResponsesCompactEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly auth: GatewayAuth;
  readonly candidate: ModelCandidate;
  readonly payload: CanonicalOpenAIResponsesCompactPayload;
}

export interface OpenAIResponsesCompactEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponsesCompact'>;
  readonly selectedCandidate: SelectedCandidate;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type OpenAIResponsesCompactEgressPipeline = Pipeline<
  OpenAIResponsesCompactEgressEntry,
  OpenAIResponsesCompactEgressExit,
  GatewayServices,
  keyof OpenAIResponsesCompactEgressEntry,
  keyof OpenAIResponsesCompactEgressExit
>;

export const createOpenAIResponsesCompactEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): OpenAIResponsesCompactEgressPipeline =>
  gatewayOperationFacts<'openaiResponsesCompact'>().compose('chat:openai-responses-compact:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalOpenAIResponsesCompactPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      selectedCandidate: required<SelectedCandidate>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      shapeOpenAIResponsesCompactEgressRequestStage,
      recordUsageStage,
      createMeasurePerformanceStage<'openaiResponsesCompact'>({
        name: 'measure-performance:openai-responses-compact',
        operation: 'chat',
      }),
      computeOpenAIResponsesCompactUsageStage,
      createNormalizeOpenAIUsageStage<'openaiResponsesCompact'>({
        name: 'normalize-usage:openai-responses-compact',
        normalizeResult: normalizeOpenAIResponsesResultUsage,
      }),
    ],
    ending: createProviderDispatchStage<'openaiResponsesCompact'>({
      name: 'provider-dispatch:openai-responses-compact',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiResponsesCompact'),
  });
