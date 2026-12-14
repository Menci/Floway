import { describe, expect, it } from 'vitest';

import { DIRECT_CONNECT_ID, DIRECT_FETCH_ID, isDirectFallbackId, normalizeProxyFallbackList } from '../src/proxy-fallback-list.ts';

describe('isDirectFallbackId', () => {
  it('identifies built-in direct fallback sentinels', () => {
    expect(isDirectFallbackId(DIRECT_FETCH_ID)).toBe(true);
    expect(isDirectFallbackId(DIRECT_CONNECT_ID)).toBe(true);
    expect(isDirectFallbackId('proxy_1')).toBe(false);
  });
});

describe('normalizeProxyFallbackList', () => {
  it('drops duplicate ids keeping the first occurrence', () => {
    expect(normalizeProxyFallbackList([
      { id: 'a' },
      { id: 'b', colos: ['HKG'] },
      { id: 'a', colos: ['NRT'] },
    ])).toEqual([
      { id: 'a' },
      { id: 'b', colos: ['HKG'] },
    ]);
  });

  it('uppercases colos, trims whitespace, dedupes within each entry', () => {
    expect(normalizeProxyFallbackList([
      { id: 'a', colos: [' hkg ', 'NRT', 'hkg', ''] },
    ])).toEqual([
      { id: 'a', colos: ['HKG', 'NRT'] },
    ]);
  });
});
