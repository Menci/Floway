import { gatewayFactsFor } from '../../../common/facts.ts';
import type { AttemptTarget } from '../../../common/stages/target-failover.ts';

export type GeminiCountTokensAttemptTarget = AttemptTarget<'geminiGenerateContentCountTokens'>;

export const geminiGenerateContentCountTokensSpace = gatewayFactsFor<'geminiGenerateContentCountTokens'>().extend<{
  attemptTargets: readonly GeminiCountTokensAttemptTarget[];
}>();
