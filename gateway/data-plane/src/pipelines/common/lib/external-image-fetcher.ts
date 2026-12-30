import { getExternalResourceFetcher, type ExternalResourceFetcher } from '@floway-dev/platform';

const MAX_REDIRECTS = 5;
const DEFAULT_MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type ExternalImageFetchResult =
  | { readonly type: 'success'; readonly finalUrl: URL; readonly status: number; readonly mediaType: string | null; readonly data: Uint8Array }
  | { readonly type: 'invalid-url' }
  | { readonly type: 'invalid-redirect'; readonly status: number; readonly reason: 'missing-location' | 'invalid-location' | 'too-many-redirects' | 'blocked-location' }
  | { readonly type: 'http-error'; readonly status: number }
  | { readonly type: 'too-large'; readonly limitBytes: number }
  | { readonly type: 'empty-body' }
  | { readonly type: 'timeout' }
  | { readonly type: 'transport-error'; readonly error: unknown };

export type ExternalImageFetcher = (url: string, signal?: AbortSignal) => Promise<ExternalImageFetchResult>;

export interface ExternalImageFetcherOptions {
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
  readonly allowRedirect?: (url: URL) => boolean;
}

const parseExternalUrl = (value: string, base?: URL): URL | null => {
  try {
    const url = base === undefined ? new URL(value) : new URL(value, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username !== '' || url.password !== '') return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
};

const contentLengthExceedsLimit = (response: Response, maxBytes: number): boolean => {
  const raw = response.headers.get('content-length');
  if (raw === null) return false;
  const value = Number(raw);
  return Number.isFinite(value) && value > maxBytes;
};

type BoundedBodyResult =
  | { readonly type: 'success'; readonly data: Uint8Array }
  | Extract<ExternalImageFetchResult, { readonly type: 'too-large' | 'empty-body' }>;

const readBoundedBody = async (response: Response, maxBytes: number): Promise<BoundedBodyResult> => {
  if (contentLengthExceedsLimit(response, maxBytes)) {
    await response.body?.cancel();
    return { type: 'too-large', limitBytes: maxBytes };
  }
  if (response.body === null) return { type: 'empty-body' };

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { type: 'too-large', limitBytes: maxBytes };
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return { type: 'empty-body' };

  const data = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { type: 'success', data };
};

const fetchExternalImage = async (
  initialUrl: URL,
  resourceFetcher: ExternalResourceFetcher,
  { maxBytes = DEFAULT_MAX_IMAGE_BYTES, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, allowRedirect }: ExternalImageFetcherOptions,
  downstreamSignal?: AbortSignal,
): Promise<ExternalImageFetchResult> => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = downstreamSignal === undefined
    ? timeoutSignal
    : AbortSignal.any([downstreamSignal, timeoutSignal]);
  let url = initialUrl;

  try {
    for (let redirectCount = 0; ; redirectCount++) {
      downstreamSignal?.throwIfAborted();
      const response = await resourceFetcher(url, signal);
      if (!REDIRECT_STATUSES.has(response.status)) {
        if (!response.ok) {
          await response.body?.cancel();
          return { type: 'http-error', status: response.status };
        }
        const body = await readBoundedBody(response, maxBytes);
        if (body.type !== 'success') return body;
        return {
          type: 'success',
          finalUrl: url,
          status: response.status,
          mediaType: response.headers.get('content-type'),
          data: body.data,
        };
      }

      await response.body?.cancel();
      if (redirectCount >= MAX_REDIRECTS) {
        return { type: 'invalid-redirect', status: response.status, reason: 'too-many-redirects' };
      }
      const location = response.headers.get('location');
      if (location === null) return { type: 'invalid-redirect', status: response.status, reason: 'missing-location' };
      const redirected = parseExternalUrl(location, url);
      if (redirected === null) return { type: 'invalid-redirect', status: response.status, reason: 'invalid-location' };
      if (allowRedirect && !allowRedirect(redirected)) {
        return { type: 'invalid-redirect', status: response.status, reason: 'blocked-location' };
      }
      url = redirected;
    }
  } catch (error) {
    downstreamSignal?.throwIfAborted();
    return timeoutSignal.aborted ? { type: 'timeout' } : { type: 'transport-error', error };
  }
};

export const createExternalImageFetcher = (
  resourceFetcher?: ExternalResourceFetcher,
  options: ExternalImageFetcherOptions = {},
): ExternalImageFetcher => {
  const requests = new Map<string, Promise<ExternalImageFetchResult>>();
  return (value, signal) => {
    signal?.throwIfAborted();
    const url = parseExternalUrl(value);
    if (url === null) return Promise.resolve({ type: 'invalid-url' });
    const cached = requests.get(url.href);
    if (cached !== undefined) return cached;
    const activeFetcher = resourceFetcher ?? getExternalResourceFetcher();
    const request = fetchExternalImage(url, activeFetcher, options, signal).catch(error => {
      if (requests.get(url.href) === request) requests.delete(url.href);
      throw error;
    });
    requests.set(url.href, request);
    return request;
  };
};
