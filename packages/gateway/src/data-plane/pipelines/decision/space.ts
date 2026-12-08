import type {
  GatewayCoreOpRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../common/index.ts';
import { defineSpace } from '@floway-dev/pipeline';

export interface DecisionUsage {
  readonly inputTokens?: number;
}

export interface DecisionCoreResponse extends GatewayCoreOpResponse<'decision'> {
  decisionUsage: DecisionUsage;
}

export const decisionCoreSpace = defineSpace<
  GatewayCoreOpRequest<'decision'>,
  DecisionCoreResponse,
  GatewayServices
>();
