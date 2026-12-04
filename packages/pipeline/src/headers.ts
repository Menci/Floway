import { isSecret, type Secret } from './secret.ts';

export type HeaderValue = string | Secret<string>;
export type HttpHeaderEntry = [string, HeaderValue];
export type HttpHeaders = Array<[string, string | Secret<string>]>;

export type ReadonlyHttpHeaders = readonly (readonly [string, HeaderValue])[];

const assertPlainHeaderValue = (name: string, value: HeaderValue): string => {
  if (isSecret(value)) {
    throw new TypeError(`Header "${name}" holds a Secret value and cannot be read as plain text`);
  }
  return value;
};

export const getHeader = (headers: ReadonlyHttpHeaders, name: string): string | undefined => {
  const lower = name.toLowerCase();
  for (const [key, value] of headers) {
    if (key.toLowerCase() === lower) return assertPlainHeaderValue(key, value);
  }
  return undefined;
};

export const getHeaders = (headers: ReadonlyHttpHeaders, name: string): string[] => {
  const lower = name.toLowerCase();
  const matched: string[] = [];
  for (const [key, value] of headers) {
    if (key.toLowerCase() === lower) matched.push(assertPlainHeaderValue(key, value));
  }
  return matched;
};

export const headersToPlainEntries = (headers: ReadonlyHttpHeaders): [string, string][] =>
  headers.map(([key, value]): [string, string] => [key, assertPlainHeaderValue(key, value)]);

export const hasHeader = (headers: ReadonlyHttpHeaders, name: string): boolean => {
  const lower = name.toLowerCase();
  for (const [key] of headers) {
    if (key.toLowerCase() === lower) return true;
  }
  return false;
};

export const setHeader = (headers: ReadonlyHttpHeaders, name: string, value: HeaderValue): HttpHeaders => {
  const lower = name.toLowerCase();
  const next: HttpHeaders = [];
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

export const deleteHeader = (headers: ReadonlyHttpHeaders, name: string): HttpHeaders => {
  const lower = name.toLowerCase();
  const next: HttpHeaders = [];
  for (const [key, existing] of headers) {
    if (key.toLowerCase() !== lower) next.push([key, existing]);
  }
  return next;
};

export const filterHeaders = (
  headers: ReadonlyHttpHeaders,
  predicate: (name: string, value: HeaderValue) => boolean,
): HttpHeaders => {
  const next: HttpHeaders = [];
  for (const [key, value] of headers) {
    if (predicate(key, value)) next.push([key, value]);
  }
  return next;
};
