import { shapeAnthropicMessagesCountTokensEgressStage } from './stages/shape-egress.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type SelectedCandidate,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Pipeline } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface AnthropicMessagesCountTokensEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: AnthropicMessagesRequestPayload;
}

export interface AnthropicMessagesCountTokensEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'anthropicMessagesCountTokens'>;
  readonly selectedCandidate: SelectedCandidate;
}

export type AnthropicMessagesCountTokensEgressPipeline = Pipeline<
  AnthropicMessagesCountTokensEgressEntry,
  AnthropicMessagesCountTokensEgressExit,
  GatewayServices,
  keyof AnthropicMessagesCountTokensEgressEntry,
  keyof AnthropicMessagesCountTokensEgressExit
>;

// Token counting is non-billable and excluded from chat performance metrics, so
// egress mounts only native request shaping and provider dispatch.
export const createAnthropicMessagesCountTokensEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): AnthropicMessagesCountTokensEgressPipeline =>
  gatewayOperationFacts<'anthropicMessagesCountTokens'>().compose('chat:anthropic-messages-count-tokens:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<AnthropicMessagesRequestPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      selectedCandidate: required<SelectedCandidate>(),
    },
    stages: [shapeAnthropicMessagesCountTokensEgressStage],
    ending: createDispatchUpstreamStage<'anthropicMessagesCountTokens'>({
      name: 'dispatch-upstream:anthropic-messages-count-tokens',
    }),
    targets: providerTargetsForOperation(plugins, 'anthropicMessagesCountTokens'),
  });
