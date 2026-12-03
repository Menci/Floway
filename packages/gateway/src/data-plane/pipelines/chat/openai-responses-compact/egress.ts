import { shapeOpenAIResponsesCompactEgressRequestStage } from './stages/shape-egress-request.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import type {
  SelectedCandidate,
  UsageEntry,
} from '../../common/facts.ts';
import { normalizeOpenAIResponsesResultUsage } from '../../common/lib/usage-normalization.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import { chatOperationFacts } from '../common/facts.ts';
import { createNormalizeOpenAIUsageStage } from '../common/stages/normalize-usage.ts';
import { billableUsageFromOpenAIResponsesResult } from '../openai-responses/lib/usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface OpenAIResponsesCompactEgressEntry {
  readonly 'http.headers': HttpHeaders;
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
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAIResponsesCompactEgressPipeline =>
  chatOperationFacts('openaiResponsesCompact').compose('chat:openai-responses-compact:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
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
      createComputeUsageStage<'openaiResponsesCompact'>({
        name: 'compute-usage:openai-responses-compact',
        extractFromResult: (value, { warn }) => {
          const billableUsage = billableUsageFromOpenAIResponsesResult(value, warn);
          return billableUsage === null ? null : { billableUsage };
        },
      }),
      createNormalizeOpenAIUsageStage<'openaiResponsesCompact'>({
        name: 'normalize-usage:openai-responses-compact',
        normalizeResult: normalizeOpenAIResponsesResultUsage,
      }),
    ],
    ending: createDispatchUpstreamStage<'openaiResponsesCompact'>({
      name: 'dispatch-upstream:openai-responses-compact',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiResponsesCompact'),
  });
