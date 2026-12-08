import { toRequestInit } from '@floway-dev/http';
import type { Fetcher } from '@floway-dev/http';

export type { Fetcher, FetchInit, HttpHeaderLines } from '@floway-dev/http';
export { toRequestInit } from '@floway-dev/http';

export const directFetcher: Fetcher = (url, init) => fetch(url, toRequestInit(init));

// extraHeaders are merged on top of a provider helper's own default headers as
// field lines so a caller can repeat header names — see HttpHeaderLines.
export interface UpstreamFetchOptions {
  readonly extraHeaders?: readonly (readonly [name: string, value: string])[];
  readonly fetcher: Fetcher;
}
