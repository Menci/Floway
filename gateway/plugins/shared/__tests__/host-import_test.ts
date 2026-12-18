import { describe, expect, test } from 'vitest';

import {
  createHostImport,
  instantiatePluginFactory,
  type PluginBaseContext,
  type PluginModule,
} from '../src/index.ts';

interface CustomPluginContext extends PluginBaseContext {
  readonly register: (item: string) => void;
}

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
  test('invokes the default factory with hostImport for generic and base plugin contexts and rejects malformed module exports', () => {
    const hostImport = createHostImport({
      '@floway-dev/upstream': Object.freeze({ marker: 'ok' }),
    });
    const received: string[] = [];

    const customPlugin: PluginModule<CustomPluginContext> = instantiatePluginFactory<CustomPluginContext>('server', 'acme', {
      default: (imp: typeof hostImport) => ({
        setup(ctx: CustomPluginContext) {
          ctx.register(`${ctx.pluginId}:${String(imp('@floway-dev/upstream').marker)}`);
        },
      }),
    }, hostImport);

    void customPlugin.setup({ pluginId: 'acme', register: item => received.push(item) });
    expect(received).toEqual(['acme:ok']);

    const seenIds: string[] = [];
    const basePlugin: PluginModule = instantiatePluginFactory('web', 'acme', {
      default: () => ({
        setup(ctx: PluginBaseContext) {
          seenIds.push(ctx.pluginId);
        },
      }),
    }, hostImport);
    void basePlugin.setup({ pluginId: 'acme' });
    expect(seenIds).toEqual(['acme']);

    expect(() => instantiatePluginFactory('server', 'acme', {}, hostImport))
      .toThrow(/default-export a factory function/);
    expect(() => instantiatePluginFactory('web', 'acme', { default: () => ({}) }, hostImport))
      .toThrow(/setup\(ctx\) function/);
  });
});
