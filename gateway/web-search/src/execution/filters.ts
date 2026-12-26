import { normalizeDomainList } from '../domain-normalize.ts';
import type { SearchFilters } from '../ir/request.ts';

// Suffix-match per Tavily and Microsoft Web IQ search-side filter
// semantics: `example.com` matches `example.com`, `www.example.com`, and
// `sub.example.com`, but NOT `evil-example.com`.
const matchesAnyDomain = (hostname: string, domains: readonly string[]): boolean => {
  for (const d of domains) {
    if (hostname === d) return true;
    if (hostname.endsWith(`.${d}`)) return true;
  }
  return false;
};

export const isUrlAllowed = (url: string, filter: SearchFilters): boolean => {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }
  const blocked = normalizeDomainList(filter.blockedDomains);
  if (blocked.length > 0 && matchesAnyDomain(hostname, blocked)) {
    return false;
  }
  const allowed = normalizeDomainList(filter.allowedDomains);
  if (allowed.length > 0 && !matchesAnyDomain(hostname, allowed)) {
    return false;
  }
  return true;
};

export const intersectAllowedDomains = (
  filters: readonly string[] | undefined,
  queryDomains: readonly string[] | undefined,
): string[] | undefined => {
  if (queryDomains === undefined) return filters === undefined ? undefined : [...filters];
  if (filters === undefined) return [...queryDomains];
  // Both lists are allow-lists. Intersecting them preserves the operator's
  // policy when a caller narrows the same dimension.
  const allowed = new Set(filters);
  return queryDomains.filter(domain => allowed.has(domain));
};
