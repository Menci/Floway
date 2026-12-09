import type { TokenUsage } from '../../../repo/types.ts';
import type {
  GatewayCoreOpRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../common/index.ts';
import { defineSpace } from '@floway-dev/pipeline';

export interface DecisionMeasuredUsage {
  readonly tokens: TokenUsage | null;
  readonly usageModelKey?: string;
}

export interface DecisionCoreResponse extends GatewayCoreOpResponse<'decision'> {
  decisionUsage: DecisionMeasuredUsage;
}

export const decisionCoreSpace = defineSpace<
  GatewayCoreOpRequest<'decision'>,
  DecisionCoreResponse,
  GatewayServices
>();
