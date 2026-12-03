import type { ProxyRecord, Repo } from '../repo/types.ts';
import { parseProxyUri, type ProxyConfig, type ProxyUriError } from '@floway-dev/proxy';

// Pairs the parsed wire config with an optional per-proxy dial deadline so a
// slow but real proxy can be granted more time without raising the bar for the
// whole gateway.
export interface ProxyEntry {
  config: ProxyConfig;
  /** ms; null means "use the dialer's default". */
  dialTimeoutMs: number | null;
}

export interface ProxyCatalog {
  readonly proxyById: Map<string, ProxyEntry>;
  readonly parseErrors: Map<string, ProxyUriError>;
}

const parseProxyEntries = (
  proxies: readonly ProxyRecord[],
  referencedIds: ReadonlySet<string>,
): ProxyCatalog => {
  const proxyById = new Map<string, ProxyEntry>();
  const parseErrors = new Map<string, ProxyUriError>();
  for (const proxy of proxies) {
    if (!referencedIds.has(proxy.id)) continue;
    try {
      proxyById.set(proxy.id, {
        config: parseProxyUri(proxy.url),
        dialTimeoutMs: proxy.dialTimeoutSeconds === null ? null : proxy.dialTimeoutSeconds * 1000,
      });
    } catch (error) {
      parseErrors.set(proxy.id, error as ProxyUriError);
    }
  }
  return { proxyById, parseErrors };
};

export const loadProxyCatalog = async (
  repo: Pick<Repo, 'proxies'>,
  referencedIds: ReadonlySet<string>,
): Promise<ProxyCatalog> => {
  if (referencedIds.size === 0) {
    return { proxyById: new Map(), parseErrors: new Map() };
  }
  const proxies = await repo.proxies.list();
  return parseProxyEntries(proxies, referencedIds);
};

// Per-run lazy proxy catalog that issues at most one `repo.proxies.list()`
// round-trip across all upstreams in the run (and zero when only built-in
// direct transports are referenced), parsing proxy rows on demand so a single
// malformed row remains isolated to upstreams that reference it.
export interface LazyProxyCatalog {
  resolve(referencedIds: ReadonlySet<string>): Promise<ProxyCatalog>;
}

export const createLazyProxyCatalog = (repo: Pick<Repo, 'proxies'>): LazyProxyCatalog => {
  let rowsPromise: Promise<readonly ProxyRecord[]> | undefined;
  const rowsById = new Map<string, ProxyRecord>();
  const parsedById = new Map<string, ProxyEntry>();
  const errorsById = new Map<string, ProxyUriError>();

  const loadRows = async (): Promise<void> => {
    rowsPromise ??= repo.proxies.list().then(rows => {
      for (const row of rows) rowsById.set(row.id, row);
      return rows;
    });
    await rowsPromise;
  };

  return {
    resolve: async referencedIds => {
      const proxyById = new Map<string, ProxyEntry>();
      const parseErrors = new Map<string, ProxyUriError>();
      if (referencedIds.size === 0) return { proxyById, parseErrors };
      await loadRows();
      for (const id of referencedIds) {
        const cached = parsedById.get(id);
        if (cached !== undefined) {
          proxyById.set(id, cached);
          continue;
        }
        const cachedErr = errorsById.get(id);
        if (cachedErr !== undefined) {
          parseErrors.set(id, cachedErr);
          continue;
        }
        const row = rowsById.get(id);
        if (row === undefined) continue;
        try {
          const entry: ProxyEntry = {
            config: parseProxyUri(row.url),
            dialTimeoutMs: row.dialTimeoutSeconds === null ? null : row.dialTimeoutSeconds * 1000,
          };
          parsedById.set(id, entry);
          proxyById.set(id, entry);
        } catch (error) {
          const uriError = error as ProxyUriError;
          errorsById.set(id, uriError);
          parseErrors.set(id, uriError);
        }
      }
      return { proxyById, parseErrors };
    },
  };
};
