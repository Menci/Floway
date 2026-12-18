import { describe, expect, test } from 'vitest';

import {
  createHostImport,
  instantiatePluginFactory,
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
});

describe('instantiatePluginFactory', () => {
  test('invokes the default factory with hostImport and rejects malformed module exports', () => {
    const hostImport = createHostImport({
      '@floway-dev/upstream': Object.freeze({ marker: 'ok' }),
    });
    const received: unknown[] = [];

    const plugin = instantiatePluginFactory<string>('server', 'acme', {
      default: (imp: typeof hostImport) => ({
        setup(ctx: { registerUpstream: (reg: string) => void }) {
          ctx.registerUpstream(String(imp('@floway-dev/upstream').marker));
        },
      }),
    }, hostImport);

    void plugin.setup({ pluginId: 'acme', registerUpstream: reg => received.push(reg) });
    expect(received).toEqual(['ok']);

    expect(() => instantiatePluginFactory('server', 'acme', {}, hostImport))
      .toThrow(/default-export a factory function/);
    expect(() => instantiatePluginFactory('web', 'acme', { default: () => ({}) }, hostImport))
      .toThrow(/setup\(ctx\) function/);
  });
});
