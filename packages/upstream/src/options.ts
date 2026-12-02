import { toRequestInit } from '@floway-dev/http';
import type { Fetcher } from '@floway-dev/http';

export type { Fetcher, FetchInit, HttpHeaderLines } from '@floway-dev/http';
export { toRequestInit } from '@floway-dev/http';

export const directFetcher: Fetcher = (url, init) => fetch(url, toRequestInit(init));
