import type { Hono } from 'hono';
import { hc } from 'hono/client';

import type { QuotaDisplay } from '@floway-dev/upstream-shared';

export interface UpstreamWebRuntime {
  readonly fetch: typeof fetch;
  readonly useQuotaDisplay: () => QuotaDisplay;
}

let currentRuntime: UpstreamWebRuntime | null = null;

export const initUpstreamWebRuntime = (runtime: UpstreamWebRuntime): void => {
  currentRuntime = runtime;
};

export const getUpstreamWebRuntime = (): UpstreamWebRuntime => {
  if (currentRuntime === null) {
    throw new Error('Upstream web runtime is not initialized — call initUpstreamWebRuntime() first');
  }
  return currentRuntime;
};

export const useQuotaDisplay = (): QuotaDisplay => getUpstreamWebRuntime().useQuotaDisplay();

// Resolves the runtime fetch lazily per call so vendor web packages can build
// their typed Hono RPC client at module scope before the host dashboard wires
// `authFetch`.
export const createUpstreamApiClient = <TRoutes extends Hono<any, any, any>>(
  kind: string,
): ReturnType<typeof hc<TRoutes>> =>
  hc<TRoutes>(`/api/upstreams/${kind}`, {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => getUpstreamWebRuntime().fetch(input, init),
  });
