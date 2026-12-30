import '@floway-dev/gateway-runtime/testing/setup';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Sval from 'sval';
import { describe, expect, test } from 'vitest';

import {
  createSvalPluginServerLoader,
  evaluateServerModuleExportWithSval,
  evaluateServerPluginWithSval,
} from '../src/plugin-sval-loader.ts';
import { createApp } from '@floway-dev/gateway';
import {
  initPluginServerLoader,
  resetPluginServerLoaderForTesting,
} from '@floway-dev/gateway-plugins';
import { createHostImport, type PluginBaseContext, type PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import {
  createAppTestHarness,
  MOCKED_FETCH_EGRESS,
} from '@floway-dev/gateway-runtime/testing';
import { buildPluginArchive } from '@floway-dev/plugin-sdk';
import {
  ACME_REQUEST_GUARD_HEADERS,
  writeAcmeRequestGuardPlugin,
} from '@floway-dev/plugin-sdk/testing';
import { withMockedFetch } from '@floway-dev/test-utils';

interface TestPluginContext extends PluginBaseContext {
  readonly registerUpstream: (registration: unknown) => void;
}

describe('plugin-sval-loader & patched sval@0.6.12 runtime', () => {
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
    } as TestPluginContext);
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

  test('isolates nested sync function* and async functions inside async function* without inAsyncGen lexical leakage', async () => {
    const source = `
      export default () => {
        let syncCleaned = false;
        let syncDelegateDone = false;

        async function* outer() {
          function* nestedSync() {
            try {
              yield 's1';
              yield 's2';
            } finally {
              syncCleaned = true;
            }
          }

          function* nestedSyncDelegate() {
            const hybrid = {
              [Symbol.iterator]() {
                let n = 0;
                return {
                  next() {
                    return n < 2 ? { value: 'sync-' + n++, done: false } : { value: 'done', done: true };
                  },
                };
              },
              [Symbol.asyncIterator]() {
                throw new Error('sync function* must not invoke Symbol.asyncIterator');
              },
            };
            const res = yield* hybrid;
            syncDelegateDone = res === 'done';
          }

          const s = nestedSync();
          const first = s.next();
          const stopped = s.return('sync-stop');
          const delegated = [...nestedSyncDelegate()];

          const helper = async () => {
            try {
              return await Promise.resolve('async-ok');
            } finally {
              await Promise.resolve();
            }
          };

          yield { first, stopped, delegated, helper: await helper() };
        }

        return {
          setup(ctx) {
            ctx.registerUpstream({
              kind: 'nested-scope-probe',
              outer,
              getFlags: () => ({ syncCleaned, syncDelegateDone }),
            });
          },
        };
      };
    `;

    const loaded = evaluateServerPluginWithSval({
      pluginId: 'nested-scope-probe',
      source,
      hostImport: createHostImport({}),
    });
    let registered: {
      outer: () => AsyncGenerator<unknown>;
      getFlags: () => { syncCleaned: boolean; syncDelegateDone: boolean };
    } | null = null;
    await loaded.setup({
      pluginId: 'nested-scope-probe',
      registerUpstream: reg => {
        registered = reg as unknown as typeof registered;
      },
    } as TestPluginContext);

    const gen = registered!.outer();
    expect(await gen.next()).toEqual({
      value: {
        first: { value: 's1', done: false },
        stopped: { value: 'sync-stop', done: true },
        delegated: ['sync-0', 'sync-1'],
        helper: 'async-ok',
      },
      done: false,
    });
    expect(await gen.next()).toEqual({ value: undefined, done: true });
    expect(registered!.getFlags()).toEqual({ syncCleaned: true, syncDelegateDone: true });
  });

  test('handles consecutive .throw(), missing iter.throw TypeError, and .return(val) cleanup yields through yield*', async () => {
    const source = `
      export default () => {
        async function* multiCatchInner() {
          try {
            yield 'start';
          } catch (e1) {
            try {
              yield 'c1:' + e1.message;
            } catch (e2) {
              try {
                yield 'c2:' + e2.message;
              } catch (e3) {
                yield 'c3:' + e3.message;
              }
            }
          }
        }
        async function* multiCatchOuter() {
          yield* multiCatchInner();
        }

        async function* missingThrowOuter() {
          let closed = false;
          const iterable = {
            [Symbol.asyncIterator]() {
              return {
                next: () => Promise.resolve({ value: 'item', done: false }),
                return: () => {
                  closed = true;
                  return Promise.resolve({ value: undefined, done: true });
                },
              };
            },
          };
          try {
            yield* iterable;
          } catch (err) {
            return err.name + ':closed=' + closed;
          }
        }

        async function* cleanupYieldInner() {
          try {
            yield 'a';
          } finally {
            await Promise.resolve();
            yield 'inner-cleanup';
          }
        }
        async function* cleanupYieldOuter() {
          try {
            const innerRet = yield* cleanupYieldInner();
            yield 'after:' + innerRet;
          } finally {
            await Promise.resolve();
          }
        }

        async function* overrideReturnInner() {
          try {
            yield 'a';
          } finally {
            return 'inner-override';
          }
        }
        async function* overrideReturnOuter() {
          yield* overrideReturnInner();
          yield 'unreachable';
        }

        async function* noReturnMethodOuter() {
          const iterable = {
            [Symbol.asyncIterator]() {
              return {
                next: () => Promise.resolve({ value: 'v', done: false }),
              };
            },
          };
          try {
            yield* iterable;
          } finally {
            await Promise.resolve();
          }
        }

        let syncDelegatedClosed = false;
        async function* syncDelegateOuter() {
          function* syncInner() {
            try {
              yield Promise.resolve('sync-p1');
              yield 'sync-p2';
            } finally {
              syncDelegatedClosed = true;
            }
          }
          yield* syncInner();
        }

        let startedBeforeReturn = false;
        async function* neverStarted() {
          startedBeforeReturn = true;
          yield 'never';
        }

        return {
          setup(ctx) {
            ctx.registerUpstream({
              kind: 'yield-star-edge-probe',
              multiCatchOuter,
              missingThrowOuter,
              cleanupYieldOuter,
              overrideReturnOuter,
              noReturnMethodOuter,
              syncDelegateOuter,
              neverStarted,
              getFlags: () => ({ syncDelegatedClosed, startedBeforeReturn }),
            });
          },
        };
      };
    `;

    const loaded = evaluateServerPluginWithSval({
      pluginId: 'yield-star-edge-probe',
      source,
      hostImport: createHostImport({}),
    });
    let registered: {
      multiCatchOuter: () => AsyncGenerator<string>;
      missingThrowOuter: () => AsyncGenerator<string>;
      cleanupYieldOuter: () => AsyncGenerator<string>;
      overrideReturnOuter: () => AsyncGenerator<string>;
      noReturnMethodOuter: () => AsyncGenerator<string>;
      syncDelegateOuter: () => AsyncGenerator<string>;
      neverStarted: () => AsyncGenerator<string>;
      getFlags: () => { syncDelegatedClosed: boolean; startedBeforeReturn: boolean };
    } | null = null;
    await loaded.setup({
      pluginId: 'yield-star-edge-probe',
      registerUpstream: reg => {
        registered = reg as unknown as typeof registered;
      },
    } as TestPluginContext);

    // 3 consecutive .throw() calls through yield*
    const gThrow = registered!.multiCatchOuter();
    expect(await gThrow.next()).toEqual({ value: 'start', done: false });
    expect(await gThrow.throw(new Error('first'))).toEqual({ value: 'c1:first', done: false });
    expect(await gThrow.throw(new Error('second'))).toEqual({ value: 'c2:second', done: false });
    expect(await gThrow.throw(new Error('third'))).toEqual({ value: 'c3:third', done: false });
    expect(await gThrow.next()).toEqual({ value: undefined, done: true });

    // Missing iter.throw closes inner iterator and throws TypeError
    const gMissing = registered!.missingThrowOuter();
    expect(await gMissing.next()).toEqual({ value: 'item', done: false });
    expect(await gMissing.throw(new Error('boom'))).toEqual({ value: 'TypeError:closed=true', done: true });

    // Inner finally yielding on .return(val) yields cleanup step, then outer resumes with inner return value
    const gCleanup = registered!.cleanupYieldOuter();
    expect(await gCleanup.next()).toEqual({ value: 'a', done: false });
    expect(await gCleanup.return('stop' as never)).toEqual({ value: 'inner-cleanup', done: false });
    expect(await gCleanup.next()).toEqual({ value: 'after:stop', done: false });
    expect(await gCleanup.next()).toEqual({ value: undefined, done: true });

    // Inner finally returning an override completes outer immediately with override value
    const gOverride = registered!.overrideReturnOuter();
    expect(await gOverride.next()).toEqual({ value: 'a', done: false });
    expect(await gOverride.return('ignored' as never)).toEqual({ value: 'inner-override', done: true });

    // Inner without .return method awaits return argument and completes outer cleanly
    const gNoRet = registered!.noReturnMethodOuter();
    expect(await gNoRet.next()).toEqual({ value: 'v', done: false });
    expect(await gNoRet.return(Promise.resolve('p-stop') as never)).toEqual({ value: 'p-stop', done: true });

    // yield* on a sync generator inside async function* unwraps Promises and forwards .return()
    const gSyncDel = registered!.syncDelegateOuter();
    expect(await gSyncDel.next()).toEqual({ value: 'sync-p1', done: false });
    expect(await gSyncDel.return('sync-del-stop' as never)).toEqual({ value: 'sync-del-stop', done: true });

    // .return() before first .next() completes immediately without executing body
    const gNever = registered!.neverStarted();
    expect(await gNever.return('early-before-start' as never)).toEqual({ value: 'early-before-start', done: true });
    expect(await gNever.next()).toEqual({ value: undefined, done: true });
    expect(registered!.getFlags()).toEqual({ syncDelegatedClosed: true, startedBeforeReturn: false });
  });

  test('preserves per-instance .return(val) across finally yields and supports labeled break in finally', async () => {
    const source = `
      export default () => {
        async function* yieldInFinally() {
          try {
            try {
              yield 1;
            } finally {
              await Promise.resolve();
              yield 2;
            }
          } finally {
            await Promise.resolve();
            yield 3;
          }
        }

        async function* labeledBreakTry() {
          lbl: try {
            yield 1;
          } finally {
            await Promise.resolve();
            break lbl;
          }
          yield 2;
        }

        async function* labeledBreakBlock() {
          lbl: {
            try {
              yield 1;
            } finally {
              break lbl;
            }
          }
          yield 'escaped';
        }

        return {
          setup(ctx) {
            ctx.registerUpstream({
              kind: 'finally-control-probe',
              yieldInFinally,
              labeledBreakTry,
              labeledBreakBlock,
            });
          },
        };
      };
    `;

    const loaded = evaluateServerPluginWithSval({
      pluginId: 'finally-control-probe',
      source,
      hostImport: createHostImport({}),
    });
    let registered: {
      yieldInFinally: () => AsyncGenerator<number | string>;
      labeledBreakTry: () => AsyncGenerator<number | string>;
      labeledBreakBlock: () => AsyncGenerator<number | string>;
    } | null = null;
    await loaded.setup({
      pluginId: 'finally-control-probe',
      registerUpstream: reg => {
        registered = reg as unknown as typeof registered;
      },
    } as TestPluginContext);

    // Interleaved concurrent generator instances keep independent return values across finally yields
    const gA = registered!.yieldInFinally();
    const gB = registered!.yieldInFinally();
    expect(await gA.next()).toEqual({ value: 1, done: false });
    expect(await gB.next()).toEqual({ value: 1, done: false });
    expect(await gA.return('stop-A' as never)).toEqual({ value: 2, done: false });
    expect(await gB.return('stop-B' as never)).toEqual({ value: 2, done: false });
    expect(await gA.next()).toEqual({ value: 3, done: false });
    expect(await gB.next()).toEqual({ value: 3, done: false });
    expect(await gA.next()).toEqual({ value: 'stop-A', done: true });
    expect(await gB.next()).toEqual({ value: 'stop-B', done: true });

    // Labeled break on TryStatement cancels pending .return()
    const gLblTry = registered!.labeledBreakTry();
    expect(await gLblTry.next()).toEqual({ value: 1, done: false });
    expect(await gLblTry.return('cancelled' as never)).toEqual({ value: 2, done: false });
    expect(await gLblTry.next()).toEqual({ value: undefined, done: true });

    // Labeled break targeting outer BlockStatement cancels pending .return()
    const gLblBlock = registered!.labeledBreakBlock();
    expect(await gLblBlock.next()).toEqual({ value: 1, done: false });
    expect(await gLblBlock.return('cancelled' as never)).toEqual({ value: 'escaped', done: false });
    expect(await gLblBlock.next()).toEqual({ value: undefined, done: true });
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
    } as TestPluginContext);

    const gen = registered!.syncGen();
    expect(Symbol.iterator in gen).toBe(true);
    expect(Symbol.asyncIterator in gen).toBe(false);
    expect(gen.next()).toEqual({ value: 0, done: false });
    expect(gen.return('stop' as never)).toEqual({ value: 'stop', done: true });
    expect(registered!.getCleaned()).toBe(true);
  });

  test('supports ObjectPattern, ArrayPattern, RestElement, and AssignmentPattern MemberExpression targets in sync and async functions', async () => {
    const source = `
      export default () => {
        const runSync = () => {
          let host;
          let port;
          const holder = {};
          ({ host, port = 443, 'lit-key': holder.lit, nested: holder.value, ...holder.objRest } = {
            host: 'github.com',
            'lit-key': 'literal-ok',
            nested: 'ok',
            extra: 1,
          });
          [holder.first, holder.def = 10, ...holder.arrRest] = ['one', undefined, 'two', 'three'];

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
            holder,
            caughtSync,
            destructureErr,
            bigintCall: bigintHolder[1n](),
          };
        };

        const runAsync = async () => {
          let host;
          let port;
          const holder = {};
          ({ host, port = 8443, 'lit-key': holder.lit, ...holder.objRest } = await Promise.resolve({
            host: 'ghe.example.com',
            'lit-key': 'async-lit',
            extra: 2,
          }));
          [holder.first, holder.def = 20, ...holder.arrRest] = await Promise.resolve(['a', undefined, 'b', 'c']);

          let caughtAsync = '';
          try {
            await Promise.reject(new Error('async-err'));
          } catch ({ message }) {
            caughtAsync = message;
          }

          return { host, port, holder, caughtAsync };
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
    } as TestPluginContext);

    expect(registered!.runSync()).toEqual({
      host: 'github.com',
      port: 443,
      holder: {
        lit: 'literal-ok',
        value: 'ok',
        objRest: { extra: 1 },
        first: 'one',
        def: 10,
        arrRest: ['two', 'three'],
      },
      caughtSync: 'sync-err',
      destructureErr: 'TypeError',
      bigintCall: 'bigint-ok',
    });
    expect(await registered!.runAsync()).toEqual({
      host: 'ghe.example.com',
      port: 8443,
      holder: {
        lit: 'async-lit',
        objRest: { extra: 2 },
        first: 'a',
        def: 20,
        arrRest: ['b', 'c'],
      },
      caughtAsync: 'async-err',
    });
  });

  test('preserves unmutated Acorn AST nodes without deleting properties and rejects invalid modules', async () => {
    const interpreter = new Sval({ ecmaVer: 'latest', sourceType: 'module', sandBox: false });
    const ast = interpreter.parse('const x = "hello"; const y = 1n;') as unknown as {
      start?: number;
      end?: number;
      body: Array<{ declarations: Array<{ init: { start?: number; end?: number; raw?: string } }> }>;
    };
    expect(typeof ast.start).toBe('number');
    expect(typeof ast.end).toBe('number');
    expect(ast.body[0]?.declarations[0]?.init.raw).toBe('"hello"');
    expect(ast.body[1]?.declarations[0]?.init.raw).toBe('1n');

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

    const loader = createSvalPluginServerLoader();
    const mod = await loader.loadServerModule({
      pluginId: 'basic',
      sha256: '1'.repeat(64),
      source: 'export default () => ({ setup() {} });',
      hostImport: createHostImport({}),
    });
    expect(typeof mod.setup).toBe('function');
  });

  test('executes compiled acme.request-guard server/index.mjs inside sval with lazy activation and SSE streaming', async () => {
    const pluginDir = await mkdtemp(join(tmpdir(), 'floway-sval-request-guard-'));
    const { app, pluginManager } = createApp({
      pluginManagerOptions: { activationMode: 'lazy' },
    });
    const harness = createAppTestHarness({
      app,
      installDefaultMocks: false,
      onReset: () => {
        pluginManager.resetForTesting();
      },
    });

    try {
      initPluginServerLoader(createSvalPluginServerLoader());
      const { adminKey, apiKey } = await harness.setupAppTest({ upstream: null });

      const configPath = await writeAcmeRequestGuardPlugin(pluginDir);
      const built = await buildPluginArchive({ configPath, writeArchive: false });
      const archiveBuffer = built.archiveBytes.buffer.slice(
        built.archiveBytes.byteOffset,
        built.archiveBytes.byteOffset + built.archiveBytes.byteLength,
      ) as ArrayBuffer;

      const installRes = await harness.requestApp('/api/plugins', {
        method: 'POST',
        headers: {
          'x-floway-admin-key': adminKey,
          'content-type': 'application/octet-stream',
        },
        body: archiveBuffer,
      });
      expect(installRes.status).toBe(201);
      const report = await installRes.json() as PluginRuntimeReport;
      expect(report.serverStatus).toBe('standby');
      expect(report.diagnostics).toEqual([]);

      const createUpstreamRes = await harness.requestApp('/api/upstreams', {
        method: 'POST',
        headers: {
          'x-floway-admin-key': adminKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'custom',
          name: 'Sval Guard Upstream',
          hue: 200,
          enabled: true,
          proxy_fallback_list: MOCKED_FETCH_EGRESS,
          config: {
            baseUrl: 'https://sval-guard.example.com',
            apiKey: 'sk-sval',
            endpoints: { openaiChatCompletions: {} },
            ingressHeadersRules: [
              { key: ACME_REQUEST_GUARD_HEADERS.traceId, value: null },
              { key: ACME_REQUEST_GUARD_HEADERS.selectedUpstream, value: null },
            ],
            modelsFetch: { enabled: false, authStyle: 'bearer' },
          },
          manual_models: [
            { upstreamModelId: 'gpt-sval', endpoints: { openaiChatCompletions: {} } },
          ],
        }),
      });
      expect(createUpstreamRes.status).toBe(201);
      const { id: upstreamId } = await createUpstreamRes.json() as { id: string };

      let seenTraceId: string | null = null;
      await withMockedFetch(async request => {
        expect(request.url).toBe('https://sval-guard.example.com/v1/chat/completions');
        seenTraceId = request.headers.get(ACME_REQUEST_GUARD_HEADERS.traceId);
        const sse = [
          `data: ${JSON.stringify({
            id: 'chatcmpl-sval',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: 'gpt-sval',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'hello from sval' }, finish_reason: 'stop' }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      }, async () => {
        const sseRes = await harness.requestApp('/v1/chat/completions', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey.key}`,
            'content-type': 'application/json',
            [ACME_REQUEST_GUARD_HEADERS.traceId]: 'sval-trace-1',
          },
          body: JSON.stringify({
            model: 'gpt-sval',
            stream: true,
            messages: [{ role: 'user', content: 'ping sval' }],
          }),
        });
        const sseText = await sseRes.text();
        expect(sseRes.status, sseText).toBe(200);
        expect(sseRes.headers.get(ACME_REQUEST_GUARD_HEADERS.attemptTag)).toBe(`${upstreamId};trace=sval-trace-1`);
        expect(sseText).toContain('hello from sval');
        expect(seenTraceId).toBe('sval-trace-1');
      });
    } finally {
      pluginManager.resetForTesting();
      resetPluginServerLoaderForTesting();
      await rm(pluginDir, { recursive: true, force: true });
    }
  }, 30_000);
});
