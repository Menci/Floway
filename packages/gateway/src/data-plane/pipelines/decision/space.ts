import type { TokenUsage } from '../../../repo/types.ts';
import type { GatewayServices } from '../common/index.ts';
import { defineSpace, type Space } from '@floway-dev/pipeline';

export interface DecisionPrivateResponse {
  'decision.usage': TokenUsage | null;
}

export const decisionSpace: Space<Record<never, never>, DecisionPrivateResponse, GatewayServices> =
  defineSpace<Record<never, never>, DecisionPrivateResponse, GatewayServices>();
