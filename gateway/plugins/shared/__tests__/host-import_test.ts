import { describe, expect, test } from 'vitest';

import {
  createHostImport,
  getHostModuleLevel,
  getHostModuleLevelAnySide,
  getHostModuleSpecifiersByLevel,
  HOST_SERVER_INTERNAL_MODULE_SPECIFIERS,
  HOST_SERVER_MODULE_LEVELS,
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_INTERNAL_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_LEVELS,
  HOST_WEB_MODULE_SPECIFIERS,
  instantiatePluginFactory,
  isInternalHostModule,
  type PluginBaseContext,
  type PluginModule,
} from '../src/index.ts';

interface CustomPluginContext extends PluginBaseContext {
  readonly register: (item: string) => void;
}

describe('host module exposure tiers', () => {
  test('classifies every whitelisted server and web host module as standard or internal', () => {
    expect(HOST_SERVER_MODULE_SPECIFIERS).toEqual(Object.keys(HOST_SERVER_MODULE_LEVELS));
    expect(HOST_WEB_MODULE_SPECIFIERS).toEqual(Object.keys(HOST_WEB_MODULE_LEVELS));

    expect(getHostModuleLevel('server', '@floway-dev/pipeline')).toBe('standard');
    expect(getHostModuleLevel('server', '@floway-dev/upstream')).toBe('standard');
    expect(getHostModuleLevel('web', '@floway-dev/web-lib')).toBe('standard');
    expect(getHostModuleLevel('server', '@floway-dev/http')).toBe('internal');
    expect(getHostModuleLevel('server', '@floway-dev/gateway-repo')).toBe('internal');
    expect(getHostModuleLevel('server', '@floway-dev/gateway-runtime')).toBe('internal');
    expect(getHostModuleLevel('server', '@floway-dev/platform')).toBe('internal');
    expect(getHostModuleLevel('server', 'node:fs')).toBeNull();
    expect(getHostModuleLevel('server', 'toString')).toBeNull();

    expect(isInternalHostModule('server', '@floway-dev/http')).toBe(true);
    expect(isInternalHostModule('server', '@floway-dev/pipeline')).toBe(false);
    expect(getHostModuleLevelAnySide('@floway-dev/http')).toBe('internal');
    expect(getHostModuleLevelAnySide('@floway-dev/web-lib')).toBe('standard');
    expect(getHostModuleLevelAnySide('node:fs')).toBeNull();

    expect(HOST_SERVER_INTERNAL_MODULE_SPECIFIERS).toEqual([
      '@floway-dev/gateway-repo',
      '@floway-dev/gateway-runtime',
      '@floway-dev/http',
      '@floway-dev/platform',
    ]);
    expect(HOST_WEB_INTERNAL_MODULE_SPECIFIERS).toEqual([]);
    expect(getHostModuleSpecifiersByLevel('server', 'internal')).toEqual(HOST_SERVER_INTERNAL_MODULE_SPECIFIERS);
    expect(getHostModuleSpecifiersByLevel('web', 'internal')).toEqual([]);
  });
});

describe('createHostImport', () => {
  test('returns whitelisted module exports and rejects unknown or prototype-inherited keys', () => {
    const fakeUpstream = Object.freeze({ upstreamRegistry: { tag: 'host' } });
    const hostImport = createHostImport({
      '@floway-dev/upstream': fakeUpstream,
    });

    expect(hostImport('@floway-dev/upstream')).toBe(fakeUpstream);
    expect(() => hostImport('node:fs')).toThrow();
    expect(() => hostImport('toString')).toThrow();
  });
});

describe('instantiatePluginFactory', () => {
  test('invokes the default factory with hostImport and rejects malformed module exports', () => {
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

    expect(() => instantiatePluginFactory('server', 'acme', {}, hostImport))
      .toThrow(/default-export a factory function/);
    expect(() => instantiatePluginFactory('web', 'acme', { default: () => ({}) }, hostImport))
      .toThrow(/setup\(ctx\) function/);
  });
});
