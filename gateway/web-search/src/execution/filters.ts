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

const parseRules = (entries: readonly string[] | undefined): DomainRule[] | undefined => entries?.flatMap(entry => {
  const value = entry.trim();
  const slash = value.indexOf('/');
  const host = normalizeDomainEntry(slash < 0 ? value : value.slice(0, slash));
  if (host === null) return [];
  return [{ host, path: slash < 0 ? undefined : value.slice(slash).split('*') }];
});

const matchesPath = (pathname: string, parts: readonly string[]): boolean => {
  let offset = 0;
  for (const [index, part] of parts.entries()) {
    const start = pathname.indexOf(part, offset);
    if (start < 0 || (index === 0 && start !== 0)) return false;
    offset = start + part.length;
  }
  return true;
};

export const resolveDomains = (filters: SearchFilters, queryDomains?: readonly string[]) => {
  const allowed = parseRules(filters.allowedDomains);
  const blocked = parseRules(filters.blockedDomains);
  const scoped = queryDomains === undefined ? undefined : normalizeDomainList(queryDomains);
  const allowedDomains = intersect(allowed && [...new Set(allowed.map(rule => rule.host))], scoped);
  // Excluding an entire host for a path-only exclusion would drop valid results.
  const blockedDomains = blocked?.filter(rule => !rule.path).map(rule => rule.host);

  const allows = (value: string | URL): boolean => {
    let url: URL;
    try {
      url = typeof value === 'string' ? new URL(value) : value;
    } catch {
      return false;
    }
    const host = url.hostname.replace(/\.$/, '');
    const matches = (rule: DomainRule) =>
      within(host, rule.host) && (!rule.path || matchesPath(url.pathname, rule.path));
    return host !== '' && !blocked?.some(matches)
      && (allowed === undefined || allowed.some(matches))
      && (scoped === undefined || scoped.some(domain => within(host, domain)));
  };

  return { allowedDomains, blockedDomains, allows };
};
