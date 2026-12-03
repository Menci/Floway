import { isOpenAIResponsesFirstOutputToken } from './lib/first-output-token.ts';
import {
  billableUsageFromOpenAIResponsesEvent,
  billableUsageFromOpenAIResponsesResult,
} from './lib/usage.ts';
import { shapeOpenAIResponsesEgressRequestStage } from './stages/shape-egress-request.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import {
  normalizeOpenAIResponsesResultUsage,
  normalizeOpenAIResponsesUsageEvent,
} from '../../common/lib/usage-normalization.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import { createOpenAIResponsesCompletenessValidator } from '../common/lib/stream-completeness.ts';
import { createNormalizeOpenAIUsageStage } from '../common/stages/normalize-usage.ts';
import { createStreamCompletenessStage } from '../common/stages/stream-completeness.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import {
  isOpenAIResponsesTerminalEvent,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface OpenAIResponsesEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: CanonicalOpenAIResponsesPayload;
}

export interface OpenAIResponsesEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponses'>;
  readonly selectedCandidate: SelectedCandidate;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type OpenAIResponsesEgressPipeline = Pipeline<
  OpenAIResponsesEgressEntry,
  OpenAIResponsesEgressExit,
  GatewayServices,
  keyof OpenAIResponsesEgressEntry,
  keyof OpenAIResponsesEgressExit
>;

export const createOpenAIResponsesEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAIResponsesEgressPipeline =>
  gatewayOperationFacts<'openaiResponses'>().compose('chat:openai-responses:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      selectedCandidate: required<SelectedCandidate>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      shapeOpenAIResponsesEgressRequestStage,
      recordUsageStage,
      createMeasurePerformanceStage<'openaiResponses'>({
        name: 'measure-performance:openai-responses',
        operation: 'chat',
        isFirstOutputToken: isOpenAIResponsesFirstOutputToken,
        isTerminalComplete: isOpenAIResponsesTerminalEvent,
        // `response.failed` and `error` arrive as terminal `Err` items; only
        // `response.incomplete` with a non-null `response.error` is an in-band
        // error on an `Ok` frame.
        isInBandError: event => event.type === 'response.incomplete' && event.response.error != null,
      }),
      createComputeUsageStage<'openaiResponses'>({
        name: 'compute-usage:openai-responses',
        extractFromResult: (value, { warn }) => {
          const billableUsage = billableUsageFromOpenAIResponsesResult(value, warn);
          return billableUsage === null ? null : { billableUsage };
        },
        createStreamReader: ({ warn }) => event => {
          const billableUsage = billableUsageFromOpenAIResponsesEvent(event, warn);
          return billableUsage === null ? null : { billableUsage };
        },
      }),
      createStreamCompletenessStage<'openaiResponses'>({
        name: 'stream-completeness:openai-responses',
        createValidator: () => createOpenAIResponsesCompletenessValidator(),
      }),
      createNormalizeOpenAIUsageStage<'openaiResponses'>({
        name: 'normalize-usage:openai-responses',
        normalizeResult: normalizeOpenAIResponsesResultUsage,
        normalizeStreamItem: (event, options) => [normalizeOpenAIResponsesUsageEvent(event, options)],
      }),
    ],
    ending: createDispatchUpstreamStage<'openaiResponses'>({
      name: 'dispatch-upstream:openai-responses',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiResponses'),
  });
