import { isReplayableBody, toRequestInit } from './request-body.ts';
import type { Fetcher } from './types.ts';

export const directFetcher: Fetcher = (url, init) => {
  const body = init.body;
  if (!isReplayableBody(body)) return fetch(url, toRequestInit(init, body));
  if (!Number.isSafeInteger(body.contentLength) || body.contentLength < 0) {
    return Promise.reject(new RangeError('Replayable body content length must be a non-negative safe integer'));
  }
  const headers = new Headers(init.headers);
  headers.set('content-length', String(body.contentLength));
  // Streaming a ReadableStream body through standard fetch (Undici/Fetch)
  // requires duplex='half' alongside fixed content-length framing.
  // https://github.com/nodejs/undici/blob/7392d6f9f565e550e9047458c275ae77aeaefbb9/lib/web/fetch/request.js#L538-L542
  const request: RequestInit & { duplex: 'half' } = {
    ...toRequestInit(init, body.open()),
    headers,
    duplex: 'half',
  };
  return fetch(url, request);
};
