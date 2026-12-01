import { ANTHROPIC_CACHE_BREAKPOINT_CAP, countCacheBreakpoints, IDENTITY_BLOCK } from './system-blocks.ts';
import type { AnthropicMessagesBoundaryCtx } from './types.ts';
import type { AnthropicMessagesTextBlock } from '@floway-dev/protocols/anthropic-messages';

// system[1]; relies on injectBillingBlock having materialized payload.system as an array (see ./index.ts chain order).
// Attaches `cache_control: { type: 'ephemeral' }` (matching live Claude Code
// traffic) only when at least 2 breakpoint slots remain so `injectDefaultTemplate`
// keeps priority for the final slot when a caller already holds 3 breakpoints.
export const injectIdentityBlock = async <TResult>(
  ctx: AnthropicMessagesBoundaryCtx,
  _env: object,
  run: () => Promise<TResult>,
): Promise<TResult> => {
  const system = ctx.payload.system as AnthropicMessagesTextBlock[];
  const existingBreakpoints = countCacheBreakpoints(ctx.payload);
  const identityBlock = existingBreakpoints <= ANTHROPIC_CACHE_BREAKPOINT_CAP - 2
    ? IDENTITY_BLOCK
    : { type: 'text' as const, text: IDENTITY_BLOCK.text };
  ctx.payload = { ...ctx.payload, system: [...system, identityBlock] };
  return await run();
};
