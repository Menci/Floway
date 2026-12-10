import type { TokenUsage } from '../../../repo/types.ts';
import { defineSpace } from '@floway-dev/pipeline';

export interface DecisionUsage {
  readonly tokens: TokenUsage | null;
}

export const decisionUsageSpace = defineSpace<
  Record<never, never>,
  { decisionUsage: DecisionUsage }
>();
