import { describe, expect, test } from 'vitest';

import {
  createHostImport,
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
} from '../src/index.ts';

describe('createHostImport', () => {
  test('returns whitelisted module exports and rejects unknown or prototype-inherited keys', () => {
    const fakeUpstream = Object.freeze({ upstreamRegistry: { tag: 'host' } });
    const hostImport = createHostImport({
      '@floway-dev/upstream': fakeUpstream,
    });

    expect(hostImport('@floway-dev/upstream')).toBe(fakeUpstream);
    expect(() => hostImport('node:fs')).toThrow(/Disallowed host module import: "node:fs"/);
    expect(() => hostImport('toString')).toThrow(/Disallowed host module import: "toString"/);
    expect(() => hostImport('constructor')).toThrow(/Disallowed host module import: "constructor"/);
  });

  test('allowlists contain unique, sorted canonical module specifiers without server/web leaks', () => {
    expect(new Set(HOST_SERVER_MODULE_SPECIFIERS).size).toBe(HOST_SERVER_MODULE_SPECIFIERS.length);
    expect(new Set(HOST_WEB_MODULE_SPECIFIERS).size).toBe(HOST_WEB_MODULE_SPECIFIERS.length);

    expect(HOST_SERVER_MODULE_SPECIFIERS).toContain('@floway-dev/upstream');
    expect(HOST_SERVER_MODULE_SPECIFIERS).toContain('@floway-dev/upstream-control-plane');
    expect(HOST_SERVER_MODULE_SPECIFIERS).toContain('@floway-dev/protocols/openai-responses');
    expect(HOST_SERVER_MODULE_SPECIFIERS).toContain('@floway-dev/translate/lowering');
    expect(HOST_SERVER_MODULE_SPECIFIERS).not.toContain('@floway-dev/protocols');

    expect(HOST_WEB_MODULE_SPECIFIERS).toContain('react');
    expect(HOST_WEB_MODULE_SPECIFIERS).toContain('react/jsx-runtime');
    expect(HOST_WEB_MODULE_SPECIFIERS).toContain('@floway-dev/upstream-web');
    expect(HOST_WEB_MODULE_SPECIFIERS).toContain('@floway-dev/web-winui');
  });
});
