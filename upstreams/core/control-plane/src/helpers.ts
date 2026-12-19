import { createDetachedFetcher, createPerRequestFetcher } from '@floway-dev/gateway-dial';
import { getRepo } from '@floway-dev/gateway-repo';
import type { Fetcher } from '@floway-dev/http';
import type { ProxyFallbackEntry, UpstreamRecord } from '@floway-dev/upstream';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const hasSecret = (value: string | undefined | null): boolean =>
  typeof value === 'string' && value.length > 0;

export const cloneValue = <T>(value: T): T => structuredClone(value);

export const statelessUpstream = (upstream: UpstreamRecord): null => {
  if (upstream.state !== null) {
    throw new Error(`Upstream ${upstream.id} (${upstream.kind}) must not carry runtime state`);
  }
  return null;
};

export const upstreamErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// Fetcher resolution for control-plane operations that fire from the
// dashboard edit form, where the in-progress proxy_fallback_list must take
// precedence over whatever is persisted. The override path validates proxy
// ids against the catalog and throws on unknown / malformed entries; the
// persisted path reuses the per-request fetcher bound to the saved row. An
// override is an unsaved policy even when the form edits a saved upstream, so
// its dials leave that upstream's proxy backoff state alone.
export const resolveControlPlaneFetcher = async (opts: {
  override?: readonly ProxyFallbackEntry[] | undefined;
  upstreamId?: string | undefined;
  runtimeLocation: string;
}): Promise<Fetcher> => {
  if (opts.override !== undefined) return await createDetachedFetcher(opts.override, opts.runtimeLocation);
  if (opts.upstreamId !== undefined) {
    const upstream = await getRepo().upstreams.getById(opts.upstreamId);
    return (await createPerRequestFetcher(opts.runtimeLocation, upstream ? [upstream] : []))(opts.upstreamId);
  }
  // Neither an in-progress edit nor a persisted row to read a policy from.
  // That is the same "no policy" state an empty list expresses, so route it
  // through the same builder instead of hard-coding a transport here.
  return await createDetachedFetcher([], opts.runtimeLocation);
};
