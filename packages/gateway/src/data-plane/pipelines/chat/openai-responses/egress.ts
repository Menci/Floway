import { isOpenAIResponsesFirstOutputToken } from './lib/first-output-token.ts';
import { computeOpenAIResponsesUsageStage } from './stages/compute-usage.ts';
import { shapeOpenAIResponsesEgressRequestStage } from './stages/shape-egress-request.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import {
  normalizeOpenAIResponsesResultUsage,
  normalizeOpenAIResponsesUsageEvent,
} from '../../common/lib/usage.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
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
  readonly auth: GatewayAuth;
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
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): OpenAIResponsesEgressPipeline =>
  gatewayOperationFacts<'openaiResponses'>().compose('chat:openai-responses:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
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
      computeOpenAIResponsesUsageStage,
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
    ending: createProviderDispatchStage<'openaiResponses'>({
      name: 'provider-dispatch:openai-responses',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiResponses'),
  });
