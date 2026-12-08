import { toRequestInit } from './request-body.ts';
import type { Fetcher } from './types.ts';

export const directFetcher: Fetcher = (url, init) => fetch(url, toRequestInit(init));
