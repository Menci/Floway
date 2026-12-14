import type { ProxyFallbackEntry } from '@floway-dev/upstream-shared';

// True when the entry is active under the request's current colo. Null means
// the runtime cannot identify its colo, so only unscoped entries match. `colos`
// is either absent (all colos) or non-empty — the wire schema rejects an
// empty array and `normalizeProxyFallbackList` strips one before storage, so
// we don't defend the "empty means all colos" interpretation here.
export const entryMatchesColo = (entry: ProxyFallbackEntry, currentColo: string | null): boolean =>
  entry.colos === undefined || (currentColo !== null && entry.colos.includes(currentColo));
