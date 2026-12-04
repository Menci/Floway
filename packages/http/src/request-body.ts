import type { FetchInit } from './types.ts';

// Lowers a `FetchInit` onto the runtime `fetch` contract by dropping an
// explicit `signal: undefined`, which `RequestInit` rejects under
// `exactOptionalPropertyTypes`.
export const toRequestInit = ({ signal, ...init }: FetchInit): RequestInit => ({
  ...init,
  ...(signal === undefined ? {} : { signal }),
});
