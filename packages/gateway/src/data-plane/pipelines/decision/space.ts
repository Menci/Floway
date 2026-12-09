import type { TokenUsage } from '../../../repo/types.ts';
import { gatewayCoreSpaces } from '../common/index.ts';

export interface DecisionMeasuredUsage {
  readonly tokens: TokenUsage | null;
}

export const decisionCoreSpace = gatewayCoreSpaces.decision.extend<
  Record<never, never>,
  { decisionUsage: DecisionMeasuredUsage }
>();
