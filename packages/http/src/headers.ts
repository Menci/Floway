import type { Secret } from '@floway-dev/pipeline';
import { revealSecret } from '@floway-dev/pipeline/transport';

export type HttpHeaderEntry = readonly [string, string | Secret<string>];
export type HttpHeaders = readonly HttpHeaderEntry[];

export const hasHeader = (headers: HttpHeaders, name: string): boolean => {
  const target = name.toLowerCase();
  return headers.some(([key]) => key.toLowerCase() === target);
};

export const getHeaders = (headers: HttpHeaders, name: string): readonly string[] => {
  const target = name.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of headers) {
    if (key.toLowerCase() !== target) continue;
    if (typeof value !== 'string') {
      throw new TypeError(`Header "${name}" carries a Secret value and cannot be read as a plain string`);
    }
    values.push(value);
  }
  return values;
};

export const getHeader = (headers: HttpHeaders, name: string): string | undefined => {
  const values = getHeaders(headers, name);
  if (values.length === 0) return undefined;
  return values.length === 1 ? values[0] : values.join(', ');
};

export const setHeader = (headers: HttpHeaders, name: string, value: string | Secret<string>): HttpHeaders => {
  const target = name.toLowerCase();
  const result: HttpHeaderEntry[] = [];
  let replaced = false;
  for (const entry of headers) {
    if (entry[0].toLowerCase() === target) {
      if (!replaced) {
        result.push([name, value]);
        replaced = true;
      }
    } else {
      result.push(entry);
    }
  }
  if (!replaced) result.push([name, value]);
  return result;
};

export const appendHeader = (headers: HttpHeaders, name: string, value: string | Secret<string>): HttpHeaders =>
  [...headers, [name, value]];

export const deleteHeader = (headers: HttpHeaders, name: string): HttpHeaders => {
  const target = name.toLowerCase();
  return headers.filter(([key]) => key.toLowerCase() !== target);
};

export const filterHeaders = (
  headers: HttpHeaders,
  predicate: (name: string, value: string | Secret<string>) => boolean,
): HttpHeaders => headers.filter(([name, value]) => predicate(name, value));

export const headersFromWeb = (headers: Headers): HttpHeaders => {
  const result: HttpHeaderEntry[] = [];
  headers.forEach((value, name) => {
    result.push([name, value]);
  });
  return result;
};

export const unwrapHeaders = (headers: HttpHeaders): [string, string][] =>
  headers.map(([name, value]) => [name, typeof value === 'string' ? value : revealSecret(value)]);

export const headersToWeb = (headers: HttpHeaders): Headers => {
  const result = new Headers();
  for (const [name, value] of headers) {
    if (typeof value !== 'string') {
      throw new TypeError(`Header "${name}" carries a Secret value and cannot be converted to Web Headers`);
    }
    result.append(name, value);
  }
  return result;
};
