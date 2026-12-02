import { IDENTITY_BLOCK, pickDefaultTemplateBlock, trimCallerCacheBreakpoints } from './system-blocks.ts';
import type { AnthropicMessagesBoundaryCtx } from './types.ts';

// Appends the cached default-template block at system[2]. Both `system[1]`
// (identity) and `system[2]` (template) carry `cache_control: { type: 'ephemeral' }`
// to match live Claude Code 2.1.333 wire traffic, using 2 of Anthropic's 4
// cache breakpoint slots.
//
// When the caller already placed more than 2 breakpoints across tools, system,
// and messages, `trimCallerCacheBreakpoints` drops the earliest caller markers
// so the caller's last 2 breakpoints are preserved alongside our 2 system
// breakpoints (total = 4).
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
  const templateBlock = pickDefaultTemplateBlock(ctx.rawModelId ?? ctx.model.upstreamModelId);
  const nextSystem = [...system, templateBlock];
  const protectedIndices = new Set<number>([nextSystem.length - 1]);
  const identityIndex = system.findIndex(b => b.text === IDENTITY_BLOCK.text && Boolean(b.cache_control));
  if (identityIndex !== -1) protectedIndices.add(identityIndex);

  ctx.payload = trimCallerCacheBreakpoints(
    { ...ctx.payload, system: nextSystem },
    protectedIndices,
  );
  return await run();
};
