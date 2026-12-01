import { getExternalResourceFetcher, type ExternalResourceFetcher } from '@floway-dev/platform';

const MAX_REDIRECTS = 5;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export type ExternalImageFetchResult =
  | { readonly type: 'success'; readonly finalUrl: URL; readonly status: number; readonly mediaType: string | null; readonly data: Uint8Array }
  | { readonly type: 'invalid-url' }
  | { readonly type: 'invalid-redirect'; readonly status: number; readonly reason: 'missing-location' | 'invalid-location' | 'too-many-redirects' }
  | { readonly type: 'http-error'; readonly status: number }
  | { readonly type: 'too-large'; readonly limitBytes: number }
  | { readonly type: 'empty-body' }
  | { readonly type: 'timeout' }
  | { readonly type: 'transport-error'; readonly error: unknown };

export type ExternalImageFetcher = (url: string, signal?: AbortSignal) => Promise<ExternalImageFetchResult>;

export interface CreateExternalImageFetcherOptions {
  readonly fetchResource?: ExternalResourceFetcher;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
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
  | Extract<ExternalImageFetchResult, { type: 'too-large' | 'empty-body' }>;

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
    for (;;) {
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
  callerSignal: AbortSignal | undefined,
  fetchResource: ExternalResourceFetcher,
  timeoutMs: number,
  maxBytes: number,
): Promise<ExternalImageFetchResult> => {
  if (callerSignal?.aborted) {
    return { type: 'transport-error', error: callerSignal.reason };
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal === undefined
    ? timeoutSignal
    : AbortSignal.any([callerSignal, timeoutSignal]);
  let url = initialUrl;

  try {
    for (let redirectCount = 0; ; redirectCount++) {
      if (callerSignal?.aborted) {
        return { type: 'transport-error', error: callerSignal.reason };
      }
      const response = await fetchResource(url, signal);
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
      url = redirected;
    }
  } catch (error) {
    if (timeoutSignal.aborted) return { type: 'timeout' };
    return { type: 'transport-error', error };
  }
};

interface InFlightExternalImage {
  readonly controller: AbortController;
  readonly promise: Promise<ExternalImageFetchResult>;
  waiters: number;
  settled: boolean;
}

// Request-scoped deduplicating external image fetcher reusable across parent
// runs and `scope.run` sub-requests. Each in-flight URL uses a flight-owned
// AbortController shared across concurrent waiters; aborting one caller races
// only that caller's signal and aborts + evicts the shared flight only when the
// last active waiter aborts.
export const createExternalImageFetcher = (
  options?: CreateExternalImageFetcherOptions,
): ExternalImageFetcher => {
  const timeoutMs = options?.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? MAX_IMAGE_BYTES;
  const flights = new Map<string, InFlightExternalImage>();

  return (value, callerSignal) => {
    if (callerSignal?.aborted) {
      return Promise.resolve({ type: 'transport-error', error: callerSignal.reason });
    }
    const url = parseExternalUrl(value);
    if (url === null) return Promise.resolve({ type: 'invalid-url' });

    const href = url.href;
    let flight = flights.get(href);
    if (flight === undefined) {
      const controller = new AbortController();
      const fetchResource = options?.fetchResource ?? getExternalResourceFetcher();
      const created: InFlightExternalImage = {
        controller,
        waiters: 0,
        settled: false,
        promise: fetchExternalImage(url, controller.signal, fetchResource, timeoutMs, maxBytes).then(result => {
          created.settled = true;
          if (controller.signal.aborted && flights.get(href) === created) {
            flights.delete(href);
          }
          return result;
        }),
      };
      flights.set(href, created);
      flight = created;
    }

    if (flight.settled) {
      return flight.promise;
    }

    const activeFlight = flight;
    if (callerSignal === undefined) {
      activeFlight.waiters += 1;
      return activeFlight.promise.finally(() => {
        activeFlight.waiters -= 1;
      });
    }
    activeFlight.waiters += 1;
    return new Promise<ExternalImageFetchResult>(resolve => {
      let finished = false;
      const finish = (result: ExternalImageFetchResult): void => {
        if (finished) return;
        finished = true;
        callerSignal.removeEventListener('abort', onAbort);
        activeFlight.waiters -= 1;
        resolve(result);
      };
      const onAbort = (): void => {
        if (finished) return;
        finished = true;
        callerSignal.removeEventListener('abort', onAbort);
        activeFlight.waiters -= 1;
        if (activeFlight.waiters === 0 && !activeFlight.settled) {
          if (flights.get(href) === activeFlight) {
            flights.delete(href);
          }
          activeFlight.controller.abort(callerSignal.reason);
        }
        resolve({ type: 'transport-error', error: callerSignal.reason });
      };

      callerSignal.addEventListener('abort', onAbort, { once: true });
      if (callerSignal.aborted) {
        onAbort();
        return;
      }
      void activeFlight.promise.then(finish);
    });
  };
};
