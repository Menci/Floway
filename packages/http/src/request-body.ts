import type { FetchInit } from './types.ts';

// Lowers an init onto the runtime `fetch` contract by dropping explicit `undefined` slots.
export const toRequestInit = ({ body, signal, ...init }: FetchInit): RequestInit => ({
  ...init,
  ...(body === undefined ? {} : { body }),
  ...(signal === undefined ? {} : { signal }),
});
