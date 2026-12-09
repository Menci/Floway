import { isSecret, type Secret } from './secret.ts';

// Business-level HTTP header representation carrying `Secret<string>` entries.
// Lives in `@floway-dev/pipeline` (never pushed down into `@floway-dev/http`,
// which stays a pure wire transport layer unaware of `Secret`). Plain readers
// fail loudly on `Secret` entries rather than silently redacting or unwrapping.
export type HeaderValue = string | Secret<string>;
export type HttpHeaderEntry = readonly [string, HeaderValue];
export type HttpHeaders = readonly HttpHeaderEntry[];

const assertPlainHeaderValue = (name: string, value: HeaderValue): string => {
  if (isSecret(value)) {
    throw new TypeError(`Header "${name}" holds a Secret value and cannot be read as plain text`);
  }
  return value;
};

export const getHeader = (headers: HttpHeaders, name: string): string | undefined => {
  const lower = name.toLowerCase();
  for (const [key, value] of headers) {
    if (key.toLowerCase() === lower) return assertPlainHeaderValue(key, value);
  }
  return undefined;
};

export const getHeaders = (headers: HttpHeaders, name: string): string[] => {
  const lower = name.toLowerCase();
  const matched: string[] = [];
  for (const [key, value] of headers) {
    if (key.toLowerCase() === lower) matched.push(assertPlainHeaderValue(key, value));
  }
  return matched;
};

export const headersToPlainEntries = (headers: HttpHeaders): [string, string][] =>
  headers.map(([key, value]): [string, string] => [key, assertPlainHeaderValue(key, value)]);

export const headersFromWebHeaders = (headers: Headers): HttpHeaders => {
  const entries: HttpHeaderEntry[] = [];
  const hasGetSetCookie = typeof headers.getSetCookie === 'function';
  for (const [name, value] of headers) {
    if (hasGetSetCookie && name.toLowerCase() === 'set-cookie') continue;
    entries.push([name, value]);
  }
  if (hasGetSetCookie) {
    for (const cookie of headers.getSetCookie()) {
      entries.push(['set-cookie', cookie]);
    }
  }
  return entries;
};

export const hasHeader = (headers: HttpHeaders, name: string): boolean => {
  const lower = name.toLowerCase();
  for (const [key] of headers) {
    if (key.toLowerCase() === lower) return true;
  }
  return false;
};

export const setHeader = (headers: HttpHeaders, name: string, value: HeaderValue): HttpHeaders => {
  const lower = name.toLowerCase();
  const next: HttpHeaderEntry[] = [];
  let replaced = false;
  for (const [key, existing] of headers) {
    if (key.toLowerCase() === lower) {
      if (!replaced) {
        next.push([name, value]);
        replaced = true;
      }
    } else {
      next.push([key, existing]);
    }
  }
  if (!replaced) next.push([name, value]);
  return next;
};

export const deleteHeader = (headers: HttpHeaders, name: string): HttpHeaders => {
  const lower = name.toLowerCase();
  const next: HttpHeaderEntry[] = [];
  for (const [key, existing] of headers) {
    if (key.toLowerCase() !== lower) next.push([key, existing]);
  }
  return next;
};

export const filterHeaders = (
  headers: HttpHeaders,
  predicate: (name: string, value: HeaderValue) => boolean,
): HttpHeaders => {
  const next: HttpHeaderEntry[] = [];
  for (const [key, value] of headers) {
    if (predicate(key, value)) next.push([key, value]);
  }
  return next;
};
