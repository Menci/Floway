import { filterHeaders, setHeader, type HttpHeaders } from '@floway-dev/http';

// Upstream response headers are propagated through a blocklist so vendor
// traces, quota state, and future end-to-end metadata remain visible. Only
// fields that intermediaries must strip, that would misdescribe a rewritten
// body, or that would leak an upstream session are removed.
const BLOCKED_UPSTREAM_HEADERS: ReadonlySet<string> = new Set([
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

export const forwardResponseHeaders = (
  headers: HttpHeaders,
  options?: {
    readonly contentType?: string;
    readonly preserveContentType?: boolean;
    readonly extra?: HttpHeaders;
  },
): HttpHeaders => {
  const preserveContentType = options?.preserveContentType ?? false;
  let result = filterHeaders(
    headers,
    name => (preserveContentType && name === 'content-type') || isForwardableUpstreamHeader(name),
  );
  if (options?.contentType !== undefined) {
    result = setHeader(result, 'content-type', options.contentType);
  }
  for (const [name, value] of options?.extra ?? []) {
    result = setHeader(result, name, value);
  }
  return result;
};
