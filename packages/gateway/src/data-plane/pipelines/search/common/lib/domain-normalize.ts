// Shared normalizer for `allowed_domains` / `blocked_domains` list entries,
// used by the local URL-allowed filter, the Tavily include/exclude payload,
// and the Microsoft Web IQ `site:` builder. Unifies on strict validation:
// trim, lowercase, drop malformed entries (schemes, ports, paths, whitespace).

const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/;

export const normalizeDomainEntry = (raw: string): string | null => {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return null;
  if (!DOMAIN_PATTERN.test(trimmed)) return null;
  return trimmed;
};

export const normalizeDomainList = (raw: readonly string[] | undefined): string[] => {
  if (raw === undefined) return [];
  const out: string[] = [];
  for (const entry of raw) {
    const normalized = normalizeDomainEntry(entry);
    if (normalized !== null) out.push(normalized);
  }
  return out;
};
