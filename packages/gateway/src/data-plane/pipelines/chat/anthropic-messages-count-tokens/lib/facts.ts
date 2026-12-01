import { gatewayFactsFor } from '../../../common/facts.ts';
import type { AttemptTarget } from '../../../common/stages/target-failover.ts';

export type AnthropicCountTokensAttemptTarget = AttemptTarget<'anthropicMessagesCountTokens'>;

export const anthropicMessagesCountTokensSpace = gatewayFactsFor<'anthropicMessagesCountTokens'>().extend<{
  attemptTargets: readonly AnthropicCountTokensAttemptTarget[];
}>();
