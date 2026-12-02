import { toRequestInit, type Fetcher } from '@floway-dev/http';

export const cloudflareFetch: Fetcher = (url, init) => fetch(url, toRequestInit(init));
