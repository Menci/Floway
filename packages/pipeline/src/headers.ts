import type { Secret } from './secret.ts';

export type HeaderValue = string | Secret<string>;
export type HttpHeaderEntry = [string, HeaderValue];
export type HttpHeaders = Array<[string, string | Secret<string>]>;

export type ReadonlyHttpHeaders = readonly (readonly [string, HeaderValue])[];

export const getHeader = (headers: ReadonlyHttpHeaders, name: string): HeaderValue | undefined => {
  const lower = name.toLowerCase();
  for (const [key, value] of headers) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
};

export const getHeaders = (headers: ReadonlyHttpHeaders, name: string): HeaderValue[] => {
  const lower = name.toLowerCase();
  const matched: HeaderValue[] = [];
  for (const [key, value] of headers) {
    if (key.toLowerCase() === lower) matched.push(value);
  }
  return matched;
};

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

export const appendHeader = (headers: ReadonlyHttpHeaders, name: string, value: HeaderValue): HttpHeaders => [
  ...headers.map(([key, existing]): HttpHeaderEntry => [key, existing]),
  [name, value],
];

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
