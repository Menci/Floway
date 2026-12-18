import { describe, expect, test } from 'vitest';

import {
  createSvalPluginServerLoader,
  evaluateServerModuleExportWithSval,
  evaluateServerPluginWithSval,
} from '../src/sval-loader.ts';
import { createHostImport } from '@floway-dev/gateway-plugins-shared';

describe('sval-loader & patched sval@0.6.12 runtime', () => {
  test('supports ES6+ async function*, yield* delegation, nested control-flow finally await, .throw() forwarding, error recovery, and custom thenables', async () => {
    const source = `
      export default (__flowayImport) => {
        const { makeThenable } = __flowayImport('test-host');
        const trace = [];

        async function* inner() {
          try {
            const prefix = await makeThenable('chunk:');
            trace.push('yield-a');
            yield prefix + 'a';
            yield Promise.resolve(prefix + 'b');
          } catch (err) {
            trace.push('inner-catch:' + err.message);
            yield 'recovered';
          } finally {
            await makeThenable('inner-cleanup');
            trace.push('inner-finally');
          }
        }

        async function* stream() {
          try {
            yield* inner();
            trace.push('after-yield-star');
          } finally {
            await makeThenable('outer-cleanup');
            trace.push('outer-finally');
          }
        }

        async function* nestedReturn() {
          try {
            for (let i = 0; i < 3; i += 1) {
              if (i === 0) {
                yield 'nested-' + i;
              }
            }
          } finally {
            await makeThenable('nested-cleanup');
            trace.push('nested-finally');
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
              nestedReturn,
              failing,
              takeTrace: () => trace.splice(0),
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
      nestedReturn: () => AsyncGenerator<string>;
      failing: () => AsyncGenerator<string>;
      takeTrace: () => string[];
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
    expect(registered!.takeTrace()).toEqual(['yield-a', 'inner-finally', 'after-yield-star', 'outer-finally']);

    const early = registered!.stream();
    expect(await early.next()).toEqual({ value: 'chunk:a', done: false });
    expect(await early.return('done' as never)).toEqual({ value: 'done', done: true });
    expect(registered!.takeTrace()).toEqual(['yield-a', 'inner-finally', 'outer-finally']);

    const thrown = registered!.stream();
    expect(await thrown.next()).toEqual({ value: 'chunk:a', done: false });
    expect(await thrown.throw(new Error('injected'))).toEqual({ value: 'recovered', done: false });
    expect(await thrown.next()).toEqual({ value: undefined, done: true });
    expect(registered!.takeTrace()).toEqual(['yield-a', 'inner-catch:injected', 'inner-finally', 'after-yield-star', 'outer-finally']);

    const nested = registered!.nestedReturn();
    expect(await nested.next()).toEqual({ value: 'nested-0', done: false });
    expect(await nested.return('stop' as never)).toEqual({ value: 'stop', done: true });
    expect(registered!.takeTrace()).toEqual(['nested-finally']);

    const failGen = registered!.failing();
    expect(await failGen.next()).toEqual({ value: 'before', done: false });
    await expect(failGen.next()).rejects.toThrow('boom-mid-stream');
    expect(await failGen.next()).toEqual({ value: undefined, done: true });
    expect(await failGen.return(undefined as never)).toEqual({ value: undefined, done: true });
  });

  test('keeps synchronous function* semantics intact without leaking async return state', async () => {
    const source = `
      export default () => {
        let cleaned = false;
        function* syncGen() {
          try {
            for (let i = 0; i < 3; i += 1) {
              yield i;
            }
          } finally {
            cleaned = true;
          }
        }
        return {
          setup(ctx) {
            ctx.registerUpstream({
              kind: 'sync-gen',
              syncGen,
              getCleaned: () => cleaned,
            });
          },
        };
      };
    `;

    const loaded = evaluateServerPluginWithSval({
      pluginId: 'sync-gen-probe',
      source,
      hostImport: createHostImport({}),
    });
    let registered: { syncGen: () => Generator<number>; getCleaned: () => boolean } | null = null;
    await loaded.setup({
      pluginId: 'sync-gen-probe',
      registerUpstream: reg => {
        registered = reg as unknown as typeof registered;
      },
    });

    const gen = registered!.syncGen();
    expect(Symbol.iterator in gen).toBe(true);
    expect(Symbol.asyncIterator in gen).toBe(false);
    expect(gen.next()).toEqual({ value: 0, done: false });
    expect(gen.return('stop' as never)).toEqual({ value: 'stop', done: true });
    expect(registered!.getCleaned()).toBe(true);
  });

  test('supports destructuring assignment, catch-param destructuring, and BigInt member keys in sync and async functions', async () => {
    const source = `
      export default () => {
        const runSync = () => {
          let host;
          let port;
          const holder = {};
          ({ host, port = 443, nested: holder.value } = { host: 'github.com', nested: 'ok' });

          let caughtSync = '';
          try {
            throw new Error('sync-err');
          } catch ({ message }) {
            caughtSync = message;
          }

          let destructureErr = '';
          try {
            try {
              throw null;
            } catch ({ message }) {
              destructureErr = message;
            }
          } catch (err) {
            destructureErr = err.name;
          }

          const bigintHolder = { [1n]: () => 'bigint-ok' };
          return {
            host,
            port,
            value: holder.value,
            caughtSync,
            destructureErr,
            bigintCall: bigintHolder[1n](),
          };
        };

        const runAsync = async () => {
          let host;
          let port;
          ({ host, port = 8443 } = await Promise.resolve({ host: 'ghe.example.com' }));

          let caughtAsync = '';
          try {
            await Promise.reject(new Error('async-err'));
          } catch ({ message }) {
            caughtAsync = message;
          }

          return { host, port, caughtAsync };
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
    expect(registered!.runSync()).toEqual({
      host: 'github.com',
      port: 443,
      value: 'ok',
      caughtSync: 'sync-err',
      destructureErr: 'TypeError',
      bigintCall: 'bigint-ok',
    });
    expect(await registered!.runAsync()).toEqual({
      host: 'ghe.example.com',
      port: 8443,
      caughtAsync: 'async-err',
    });
  });

  test('rejects synchronous top-level throws, top-level await, non-function default exports, and invalid loader budgets', async () => {
    expect(() => evaluateServerModuleExportWithSval(
      'broken-top',
      'throw new Error("sync-top-boom"); export default () => ({});',
    )).toThrow('sync-top-boom');

    expect(() => evaluateServerModuleExportWithSval(
      'tla-plugin',
      'await Promise.reject(new Error("tla-boom")); export default () => ({});',
    )).toThrow('top-level await');

    expect(() => evaluateServerModuleExportWithSval(
      'non-fn-plugin',
      'export default 42;',
    )).toThrow('must default-export a factory function');

    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      expect(() => createSvalPluginServerLoader({ maxActivePlugins: invalid })).toThrow(RangeError);
    }

    const loader = createSvalPluginServerLoader({ maxActivePlugins: 3 });
    expect(loader.maxActivePlugins).toBe(3);
    const mod = await loader.loadServerModule({
      pluginId: 'basic',
      sha256: '1'.repeat(64),
      source: 'export default () => ({ setup() {} });',
      hostImport: createHostImport({}),
    });
    expect(typeof mod.setup).toBe('function');
  });
});
