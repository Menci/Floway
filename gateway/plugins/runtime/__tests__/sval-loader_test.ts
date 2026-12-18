import { describe, expect, test } from 'vitest';

import {
  createSvalPluginServerLoader,
  evaluateServerModuleExportWithSval,
  evaluateServerPluginWithSval,
} from '../src/sval-loader.ts';
import { createHostImport } from '@floway-dev/gateway-plugins-shared';

describe('sval-loader & patched sval@0.6.12 runtime', () => {
  test('supports ES6+ async function*, yield* delegation, finally await, error recovery, and custom thenables', async () => {
    const source = `
      export default (__flowayImport) => {
        const { makeThenable } = __flowayImport('test-host');
        let finallyRan = false;

        async function* inner() {
          const prefix = await makeThenable('chunk:');
          yield prefix + 'a';
          yield Promise.resolve(prefix + 'b');
        }

        async function* stream() {
          try {
            yield* inner();
          } finally {
            await makeThenable('cleanup');
            finallyRan = true;
          }
        }

        async function* failing() {
          yield 'before';
          throw new Error('boom-mid-stream');
        }

        return {
          setup(ctx) {
            ctx.registerUpstream({
              kind: 'sval-async-probe',
              stream,
              failing,
              getFinallyRan: () => finallyRan,
            });
          },
        };
      };
    `;

    const hostImport = createHostImport({
      'test-host': {
        makeThenable: (value: string) => ({
          then(resolve: (v: string) => void) {
            queueMicrotask(() => resolve(value));
          },
        }),
      },
    });

    const loaded = evaluateServerPluginWithSval({
      pluginId: 'async-probe',
      source,
      hostImport,
    });

    let registered: {
      stream: () => AsyncGenerator<string>;
      failing: () => AsyncGenerator<string>;
      getFinallyRan: () => boolean;
    } | null = null;
    await loaded.setup({
      pluginId: 'async-probe',
      registerUpstream: reg => {
        registered = reg as unknown as typeof registered;
      },
    });
    expect(registered).not.toBeNull();

    const gen = registered!.stream();
    expect(Symbol.asyncIterator in gen).toBe(true);
    expect(Symbol.iterator in gen).toBe(false);

    const collected: string[] = [];
    for await (const item of gen) {
      collected.push(item);
    }
    expect(collected).toEqual(['chunk:a', 'chunk:b']);
    expect(registered!.getFinallyRan()).toBe(true);

    // Early .return() must await async cleanup in finally.
    const early = registered!.stream();
    expect(await early.next()).toEqual({ value: 'chunk:a', done: false });
    expect(await early.return('done' as never)).toEqual({ value: 'done', done: true });

    // Error recovery: subsequent calls after rejection resolve cleanly to done.
    const failGen = registered!.failing();
    expect(await failGen.next()).toEqual({ value: 'before', done: false });
    await expect(failGen.next()).rejects.toThrow('boom-mid-stream');
    expect(await failGen.next()).toEqual({ value: undefined, done: true });
    expect(await failGen.return(undefined as never)).toEqual({ value: undefined, done: true });
  });

  test('supports object and default destructuring assignment onto existing let bindings in sync and async functions', async () => {
    const source = `
      export default () => {
        const runSync = () => {
          let host;
          let port;
          const holder = {};
          ({ host, port = 443, nested: holder.value } = { host: 'github.com', nested: 'ok' });
          return { host, port, value: holder.value };
        };
        const runAsync = async () => {
          let host;
          let port;
          ({ host, port = 8443 } = await Promise.resolve({ host: 'ghe.example.com' }));
          return { host, port };
        };
        return {
          setup(ctx) {
            ctx.registerUpstream({ kind: 'destruct', runSync, runAsync });
          },
        };
      };
    `;
    const loaded = evaluateServerPluginWithSval({
      pluginId: 'destruct-probe',
      source,
      hostImport: createHostImport({}),
    });
    let registered: { runSync: () => unknown; runAsync: () => Promise<unknown> } | null = null;
    await loaded.setup({
      pluginId: 'destruct-probe',
      registerUpstream: reg => {
        registered = reg as unknown as typeof registered;
      },
    });
    expect(registered!.runSync()).toEqual({ host: 'github.com', port: 443, value: 'ok' });
    expect(await registered!.runAsync()).toEqual({ host: 'ghe.example.com', port: 8443 });
  });

  test('propagates synchronous top-level module throws instead of leaving unhandled rejections', () => {
    expect(() => evaluateServerModuleExportWithSval(
      'broken-top',
      'throw new Error("sync-top-boom"); export default () => ({});',
    )).toThrow('sync-top-boom');
  });

  test('bounds cached modules with LRU eviction and supports explicit plugin eviction', async () => {
    const loader = createSvalPluginServerLoader({ maxActivePlugins: 2, maxCachedModules: 2 });
    const hostImport = createHostImport({});
    const makeSource = (tag: string) => `
      let evalCount = 0;
      export default () => {
        evalCount += 1;
        return {
          setup(ctx) {
            ctx.registerUpstream({ kind: ${JSON.stringify(tag)}, evalCount });
          },
        };
      };
    `;

    const modA1 = await loader.loadServerModule({ pluginId: 'a', sha256: '1'.repeat(64), source: makeSource('a'), hostImport });
    const modB = await loader.loadServerModule({ pluginId: 'b', sha256: '2'.repeat(64), source: makeSource('b'), hostImport });
    expect(loader.cachedModuleCount).toBe(2);

    // Touch 'a' so 'b' becomes LRU.
    const modA2 = await loader.loadServerModule({ pluginId: 'a', sha256: '1'.repeat(64), source: makeSource('a'), hostImport });
    expect(modA2).toBe(modA1);

    // Loading 'c' evicts 'b', keeping 'a' and 'c'.
    await loader.loadServerModule({ pluginId: 'c', sha256: '3'.repeat(64), source: makeSource('c'), hostImport });
    expect(loader.cachedModuleCount).toBe(2);

    const modBReloaded = await loader.loadServerModule({ pluginId: 'b', sha256: '2'.repeat(64), source: makeSource('b'), hostImport });
    expect(modBReloaded).not.toBe(modB);

    loader.evict('b');
    expect(loader.cachedModuleCount).toBe(1);
    loader.clearCacheForTesting();
    expect(loader.cachedModuleCount).toBe(0);
  });
});
