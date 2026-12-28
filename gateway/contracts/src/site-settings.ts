import type { RuntimeKind } from './runtime-info.ts';

// Cloudflare Workers isolates are memory-capped at 128 MiB, so large request
// field offloading defaults to enabled there; self-hosted Node.js deployments
// have ample heap and avoid unnecessary local disk I/O by default.
export const defaultOffloadLargeRequestFields = (runtimeKind: RuntimeKind): boolean =>
  runtimeKind === 'cloudflare';

export const resolveOffloadLargeRequestFields = (
  setting: boolean | null,
  runtimeKind: RuntimeKind,
): boolean => setting ?? defaultOffloadLargeRequestFields(runtimeKind);
