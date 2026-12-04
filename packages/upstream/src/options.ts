import { toRequestInit } from '@floway-dev/http';
import type { Fetcher, FetchInit } from '@floway-dev/http';

export type { Fetcher, FetchInit, HttpHeaderLines } from '@floway-dev/http';
export { toRequestInit } from '@floway-dev/http';

export const directFetcher: Fetcher = (url, init) => fetch(url, toRequestInit(init));

// extraHeaders are merged on top of the helper's own default headers. They
// are field lines rather than a `Headers` so a caller can send one name
// several times — see HttpHeaderLines.
export interface UpstreamFetchOptions {
  extraHeaders?: readonly (readonly [name: string, value: string])[];
  fetcher: Fetcher;
  wrapUpstreamCall: <T>(dispatch: () => Promise<T>) => Promise<T>;
}

// Identity wrapper for callers outside per-request timing — model-listing
// helpers and auxiliary probes.
export const identityWrapUpstreamCall = <T>(dispatch: () => Promise<T>): Promise<T> => dispatch();

// Transfer a request into the fetcher exactly once. Clearing the slot
// immediately leaves the fetcher as the request's only owner.
export const dispatchUpstreamFetch = (
  options: Pick<UpstreamFetchOptions, 'fetcher' | 'wrapUpstreamCall'>,
  url: string,
  init: FetchInit,
): Promise<Response> => {
  let owned: FetchInit | undefined = init;
  return options.wrapUpstreamCall(() => {
    if (owned === undefined) throw new Error('upstream fetch dispatch invoked more than once');
    const request = owned;
    owned = undefined;
    return options.fetcher(url, request);
  });
};
