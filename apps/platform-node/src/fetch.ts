import { toRequestInit, type Fetcher } from '@floway-dev/http';

export const nodeFetch: Fetcher = (url, init) => fetch(url, toRequestInit(init));
