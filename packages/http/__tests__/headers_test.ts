import { describe, expect, it } from 'vitest';

import { unwrapHeaders } from '../src/headers.ts';
import {
  appendHeader,
  deleteHeader,
  filterHeaders,
  getHeader,
  getHeaders,
  hasHeader,
  headersFromWeb,
  headersToWeb,
  setHeader,
} from '../src/index.ts';
import type { HttpHeaders } from '../src/index.ts';
import { secret } from '@floway-dev/pipeline';
import { revealSecret } from '@floway-dev/pipeline/transport';

describe('HTTP header helpers', () => {
  it('matches names case-insensitively and preserves multiplicity', () => {
    let headers: HttpHeaders = [
      ['Content-Type', 'application/json'],
      ['X-Custom', 'one'],
    ];
    headers = appendHeader(headers, 'x-custom', 'two');

    expect(hasHeader(headers, 'content-type')).toBe(true);
    expect(hasHeader(headers, 'CONTENT-TYPE')).toBe(true);
    expect(hasHeader(headers, 'x-missing')).toBe(false);

    expect(getHeader(headers, 'content-type')).toBe('application/json');
    expect(getHeader(headers, 'X-CUSTOM')).toBe('one, two');
    expect(getHeader(headers, 'x-missing')).toBeUndefined();

    expect(getHeaders(headers, 'x-custom')).toEqual(['one', 'two']);
    expect(getHeaders(headers, 'x-missing')).toEqual([]);
  });

  it('replaces duplicates in place with setHeader and preserves untouched entry identities', () => {
    const keptEntry = ['X-Keep', 'value'] as const;
    const original: HttpHeaders = [
      ['X-Multi', 'first'],
      keptEntry,
      ['x-multi', 'second'],
    ];

    const updated = setHeader(original, 'X-Multi', 'only');
    expect(updated).toEqual([
      ['X-Multi', 'only'],
      ['X-Keep', 'value'],
    ]);
    expect(updated[1]).toBe(keptEntry);
    expect(original).toHaveLength(3);

    const added = setHeader(updated, 'X-New', 'fresh');
    expect(added).toEqual([
      ['X-Multi', 'only'],
      ['X-Keep', 'value'],
      ['X-New', 'fresh'],
    ]);
    expect(added[1]).toBe(keptEntry);
  });

  it('deletes and filters headers without mutating inputs', () => {
    const authSecret = secret('Bearer tok');
    const original: HttpHeaders = [
      ['Authorization', authSecret],
      ['X-Drop', '1'],
      ['x-drop', '2'],
      ['X-Keep', 'ok'],
    ];

    const deleted = deleteHeader(original, 'X-DROP');
    expect(deleted).toEqual([
      ['Authorization', authSecret],
      ['X-Keep', 'ok'],
    ]);
    expect(original).toHaveLength(4);

    const filtered = filterHeaders(original, name => name.toLowerCase() !== 'x-drop');
    expect(filtered).toEqual([
      ['Authorization', authSecret],
      ['X-Keep', 'ok'],
    ]);
    expect(filtered[0]?.[1]).toBe(authSecret);
  });

  it('preserves Secret<string> markings, rejects them in plain readers and headersToWeb, and unwraps only via internal unwrapHeaders', () => {
    const token = secret('raw-key').map(value => `Bearer ${value}`);
    const headers: HttpHeaders = [
      ['Authorization', token],
      ['X-Route', 'a'],
      ['X-Route', 'b'],
    ];

    expect(hasHeader(headers, 'authorization')).toBe(true);
    expect(() => getHeader(headers, 'authorization')).toThrow(TypeError);
    expect(() => getHeaders(headers, 'authorization')).toThrow(TypeError);
    expect(() => headersToWeb(headers)).toThrow(TypeError);
    expect(String(headers[0]?.[1])).toBe('[secret]');

    expect(unwrapHeaders(headers)).toEqual([
      ['Authorization', 'Bearer raw-key'],
      ['X-Route', 'a'],
      ['X-Route', 'b'],
    ]);
    expect(revealSecret(token)).toBe('Bearer raw-key');
  });

  it('never infers secrecy from header names in headersFromWeb and preserves Set-Cookie multiplicity in headersToWeb', () => {
    const web = new Headers();
    web.append('Authorization', 'Bearer client-token');
    web.append('X-Api-Key', 'sk-plain');
    web.append('Set-Cookie', 'a=1; Path=/');
    web.append('Set-Cookie', 'b=2; Path=/');

    const parsed = headersFromWeb(web);
    expect(getHeader(parsed, 'authorization')).toBe('Bearer client-token');
    expect(getHeader(parsed, 'x-api-key')).toBe('sk-plain');
    expect(getHeaders(parsed, 'set-cookie')).toEqual(['a=1; Path=/', 'b=2; Path=/']);

    const roundTripped = headersToWeb(parsed);
    expect(roundTripped.get('authorization')).toBe('Bearer client-token');
    expect(roundTripped.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
  });

  it('rejects forged non-secret objects when unwrapping', () => {
    const forged = { map: () => ({}) } as unknown as HttpHeaders[number][1];
    expect(() => unwrapHeaders([['Authorization', forged]])).toThrow(TypeError);
  });
});
