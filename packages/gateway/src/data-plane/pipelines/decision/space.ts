import type { TokenUsage } from '../../../repo/types.ts';
import type {
  GatewayCoreBaseRequest,
  GatewayCoreResponse,
  GatewayServices,
} from '../common/index.ts';
import { defineSpace } from '@floway-dev/pipeline';
import type { UpstreamOpMap } from '@floway-dev/upstream';

export interface DecisionMeasuredUsage {
  readonly tokens: TokenUsage | null;
}

export type DecisionCoreRequest =
  GatewayCoreBaseRequest & UpstreamOpMap['decision']['request'] & { modelId: string };

export interface DecisionCoreResponse extends GatewayCoreResponse<'decision'> {
  decisionUsage: DecisionMeasuredUsage;
}

export const decisionCoreSpace = defineSpace<
  DecisionCoreRequest,
  DecisionCoreResponse,
  GatewayServices
>();
