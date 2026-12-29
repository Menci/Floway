import { normalizeDomainEntry, normalizeDomainList } from '../domain-normalize.ts';
import type { SearchFilters } from '../ir/request.ts';

// A domain includes its subdomains, but not siblings or lookalike suffixes.
// https://developers.openai.com/api/docs/guides/tools-web-search
const within = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

const intersect = (tool: string[] | undefined, query: string[] | undefined): string[] | undefined => {
  if (tool === undefined) return query;
  if (query === undefined) return tool;
  // Each non-empty intersection is the more specific of the two domains.
  return [...new Set([
    ...query.filter(host => tool.some(domain => within(host, domain))),
    ...tool.filter(host => query.some(domain => within(host, domain))),
  ])];
};

// Search filters can restrict a domain to a path prefix with '*' wildcards.
// Only hostname hints can be sent to the underlying search engines.
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools#domain-filtering
interface DomainRule {
  readonly host: string;
  readonly path: readonly string[] | undefined;
}

const parseRules = (entries: readonly string[] | undefined): DomainRule[] | undefined => {
  if (entries === undefined || entries.length === 0) return undefined;
  return entries.flatMap(entry => {
    const value = entry.trim();
    const slash = value.indexOf('/');
    const host = normalizeDomainEntry(slash < 0 ? value : value.slice(0, slash));
    if (host === null) return [];
    const path = slash < 0 ? undefined : value.slice(slash).split('*');
    // Both "/" and "/*" cover every path, even when only the target host is known.
    return [{ host, path: path?.join('') === '/' ? undefined : path }];
  });
};

const endsOnPathBoundary = (pathname: string, segment: string, start: number): boolean => {
  if (segment.endsWith('/')) return true;
  const end = start + segment.length;
  return end === pathname.length || pathname[end] === '/';
};

const matchesPath = (pathname: string, parts: readonly string[]): boolean => {
  const first = parts[0]!;
  if (!pathname.startsWith(first)) return false;
  if (parts.length === 1) return endsOnPathBoundary(pathname, first, 0);
  let offset = first.length;
  for (let index = 1; index < parts.length - 1; index++) {
    const part = parts[index]!;
    const start = pathname.indexOf(part, offset);
    if (start < 0) return false;
    offset = start + part.length;
  }
  const last = parts.at(-1)!;
  if (last === '') return true;
  for (let start = pathname.indexOf(last, offset); start >= 0; start = pathname.indexOf(last, start + 1)) {
    if (endsOnPathBoundary(pathname, last, start)) return true;
  }
  return false;
};

export const resolveDomains = (filters: SearchFilters, queryDomains?: readonly string[]) => {
  const allowed = parseRules(filters.allowedDomains);
  const blocked = parseRules(filters.blockedDomains);
  const scoped = queryDomains === undefined ? undefined : normalizeDomainList(queryDomains);
  const allowedDomains = intersect(allowed && [...new Set(allowed.map(rule => rule.host))], scoped);
  // Excluding an entire host for a path-only exclusion would drop valid results.
  const blockedDomains = blocked?.filter(rule => !rule.path).map(rule => rule.host);

  const allows = (value: string | URL, destinationHost?: string | null): boolean => {
    if (destinationHost === null) return false;
    let url: URL;
    try {
      url = typeof value === 'string' ? new URL(value) : value;
    } catch {
      return false;
    }
    const host = url.hostname.replace(/\.$/, '');
    const matches = (rule: DomainRule) =>
      within(host, rule.host) && (!rule.path || matchesPath(url.pathname, rule.path));
    if (host === '' || blocked?.some(matches)) return false;
    if (scoped && !scoped.some(domain => within(destinationHost ?? host, domain))) return false;
    if (destinationHost === undefined) return allowed === undefined || allowed.some(matches);

    // The redirect path says nothing about the destination path. Require a
    // whole-host allowance and reject any applicable destination exclusion.
    return !blocked?.some(rule => within(destinationHost, rule.host))
      && (allowed === undefined || allowed.some(rule => !rule.path && within(destinationHost, rule.host)));
  };

  const restricted = allowedDomains !== undefined || (blocked?.length ?? 0) > 0;
  return { allowedDomains, blockedDomains, allows, restricted };
};
