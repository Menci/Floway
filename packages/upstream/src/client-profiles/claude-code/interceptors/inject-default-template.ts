import { ANTHROPIC_CACHE_BREAKPOINT_CAP, countCacheBreakpoints, pickDefaultTemplateBlock } from './system-blocks.ts';
import type { AnthropicMessagesBoundaryCtx } from './types.ts';

// Appends the cached default-template block at system[2]. The block normally
// carries `cache_control: { type: 'ephemeral' }` so Anthropic's prompt cache
// keys on the (billing, identity, template) triplet up to here; the billing
// block intentionally sits BEFORE this cache breakpoint so its per-request
// fingerprint never invalidates the cached prefix.
//
// When the caller's payload is already at or near the four-breakpoint cap,
// adding our breakpoint would push the request over the limit and Anthropic
// rejects with HTTP 400. In that case we still inject the template text
// (real CC's shape relies on three system blocks) but demote it to an
// un-cached block. The caller's own breakpoints stay where they are — if
// the caller already exceeds the cap, that overage is theirs to fix.
//
// Chain order in ./index.ts guarantees `system` is already a fresh array
// when this runs.
export const injectDefaultTemplate = async <TResult>(
  ctx: AnthropicMessagesBoundaryCtx,
  _env: object,
  run: () => Promise<TResult>,
): Promise<TResult> => {
  if (!Array.isArray(ctx.payload.system)) {
    throw new Error('inject-default-template: expected system to be an array (inject-billing-block must run first)');
  }
  const system = ctx.payload.system;
  const callerBreakpoints = countCacheBreakpoints(ctx.payload);
  const wouldOverflowBreakpointCap = callerBreakpoints >= ANTHROPIC_CACHE_BREAKPOINT_CAP;
  const baseTemplate = pickDefaultTemplateBlock(ctx.payload.model);
  const templateBlock = wouldOverflowBreakpointCap
    ? { type: 'text' as const, text: baseTemplate.text }
    : baseTemplate;
  ctx.payload = { ...ctx.payload, system: [...system, templateBlock] };
  return await run();
};
