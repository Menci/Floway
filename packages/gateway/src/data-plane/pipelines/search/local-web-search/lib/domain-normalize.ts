// Shared normalizer for `allowed_domains` / `blocked_domains` entries used by
// the local URL-allowed filter, Tavily include/exclude payloads, Jina `X-Site`,
// and Microsoft Web IQ `site:` builders.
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
