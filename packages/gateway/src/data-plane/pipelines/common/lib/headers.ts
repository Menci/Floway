import type { HttpHeaders } from '@floway-dev/http';

// Upstream response headers are propagated through a blocklist so vendor
// traces, quota state, and future end-to-end metadata remain visible. Only
// fields that intermediaries must strip, that would misdescribe a rewritten
// body, or that would leak an upstream session are removed.
export const BLOCKED_UPSTREAM_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
  'content-type',
  'set-cookie',
  'set-cookie2',
]);

export const isForwardableUpstreamHeader = (name: string): boolean =>
  !BLOCKED_UPSTREAM_HEADERS.has(name.toLowerCase());

export const mergeForwardedHttpHeaders = (
  base: HttpHeaders,
  upstream: HttpHeaders | undefined,
): HttpHeaders => {
  if (upstream === undefined) return base;
  const forwardable = upstream.filter(([name]) => isForwardableUpstreamHeader(name));
  if (forwardable.length === 0) return base;
  const overridden = new Set(forwardable.map(([name]) => name.toLowerCase()));
  const keptBase = base.filter(([name]) => !overridden.has(name.toLowerCase()));
  return [...keptBase, ...forwardable];
};

export const httpHeadersToPairs = (
  headers: HttpHeaders,
): ReadonlyArray<readonly [string, string]> =>
  headers.flatMap(([name, value]) => (typeof value === 'string' ? [[name, value] as const] : []));

export const webHeadersToPairs = (
  headers: Headers,
): ReadonlyArray<readonly [string, string]> => {
  const pairs: Array<readonly [string, string]> = [];
  headers.forEach((value, name) => {
    pairs.push([name, value]);
  });
  return pairs;
};
