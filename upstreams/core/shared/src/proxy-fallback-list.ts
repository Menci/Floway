// One entry in `UpstreamRecord.proxyFallbackList`. `id` is the proxy id from
// the proxies catalog or a built-in transport (`direct_fetch`,
// `direct_connect`). `colos` is an optional whitelist of location tags
// (Cloudflare colos / the Node `RUNTIME_LOCATION` env var); when set, the dial
// layer only attempts this entry from a request that landed in one of the
// listed locations. Missing means "all locations". An empty array is never
// persisted — the wire schema rejects it and `normalizeProxyFallbackList`
// strips it.
export interface ProxyFallbackEntry {
  id: string;
  colos?: string[];
}

// Built-in egress candidates occupy the same ordered fallback list as
// operator-managed proxies, but do not resolve through the proxies table.
export const DIRECT_FETCH_ID = 'direct_fetch';
export const DIRECT_CONNECT_ID = 'direct_connect';

export const DIRECT_FALLBACK_IDS = [DIRECT_FETCH_ID, DIRECT_CONNECT_ID] as const;

export const isDirectFallbackId = (id: string): id is typeof DIRECT_FALLBACK_IDS[number] =>
  id === DIRECT_FETCH_ID || id === DIRECT_CONNECT_ID;

const normalizeColos = (colos: readonly string[] | undefined): string[] | undefined => {
  if (colos === undefined) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of colos) {
    const c = raw.trim().toUpperCase();
    if (c === '' || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  return out.length === 0 ? undefined : out;
};

// Treat the list as a SET by `id` semantics: a duplicate entry has no meaning
// beyond "try once", so silently drop repeats. The first occurrence's `colos`
// whitelist wins on conflict. Colo codes are uppercased so the dial-time
// match against `getRuntimeLocation` (which uppercases CF's `request.cf.colo` and
// the Node `RUNTIME_LOCATION` env var) and the dashboard's free-form input
// stay aligned.
export const normalizeProxyFallbackList = (entries: readonly ProxyFallbackEntry[]): ProxyFallbackEntry[] => {
  const seen = new Set<string>();
  const result: ProxyFallbackEntry[] = [];
  for (const raw of entries) {
    const id = raw.id.trim();
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    const colos = normalizeColos(raw.colos);
    result.push(colos === undefined ? { id } : { id, colos });
  }
  return result;
};
