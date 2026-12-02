import { isAnthropicMessagesFirstOutputToken } from './lib/first-output-token.ts';
import { computeAnthropicMessagesUsageStage } from './stages/compute-usage.ts';
import { shapeAnthropicMessagesEgressRequestStage } from './stages/shape-egress-request.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import { createAnthropicMessagesCompletenessValidator } from '../common/lib/stream-completeness.ts';
import { createStreamCompletenessStage } from '../common/stages/stream-completeness.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface AnthropicMessagesEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly auth: GatewayAuth;
  readonly candidate: ModelCandidate;
  readonly payload: AnthropicMessagesRequestPayload;
}

export interface AnthropicMessagesEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'anthropicMessages'>;
  readonly selectedCandidate: SelectedCandidate;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type AnthropicMessagesEgressPipeline = Pipeline<
  AnthropicMessagesEgressEntry,
  AnthropicMessagesEgressExit,
  GatewayServices,
  keyof AnthropicMessagesEgressEntry,
  keyof AnthropicMessagesEgressExit
>;

export const createAnthropicMessagesEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): AnthropicMessagesEgressPipeline =>
  gatewayOperationFacts<'anthropicMessages'>().compose('chat:anthropic-messages:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      candidate: required<ModelCandidate>(),
      payload: required<AnthropicMessagesRequestPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      selectedCandidate: required<SelectedCandidate>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      shapeAnthropicMessagesEgressRequestStage,
      recordUsageStage,
      createMeasurePerformanceStage<'anthropicMessages'>({
        name: 'measure-performance:anthropic-messages',
        operation: 'chat',
        isFirstOutputToken: isAnthropicMessagesFirstOutputToken,
        isTerminalComplete: event => event.type === 'message_stop',
      }),
      computeAnthropicMessagesUsageStage,
      createStreamCompletenessStage<'anthropicMessages'>({
        name: 'stream-completeness:anthropic-messages',
        createValidator: () => createAnthropicMessagesCompletenessValidator(),
      }),
    ],
    ending: createProviderDispatchStage<'anthropicMessages'>({
      name: 'provider-dispatch:anthropic-messages',
    }),
    targets: providerTargetsForOperation(plugins, 'anthropicMessages'),
  });
