import { describe, expect, it } from 'vitest';

import {
  carryResources,
  compile,
  compose,
  createHostScope,
  createStream,
  defineSpace,
  defineTerminal,
  deleteHeader,
  err,
  filterHeaders,
  getHeader,
  getHeaders,
  hasHeader,
  headersFromWebHeaders,
  headersToPlainEntries,
  isSecret,
  ok,
  required,
  secret,
  setHeader,
  unwrapSecret,
} from '../src/index.ts';
import type { Err, HttpHeaders, LogEntry, Ok, Result, Secret, Stream } from '../src/index.ts';
import { isResult } from '../src/result.ts';

const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

describe('Floway pipeline adapters (Result, Secret, HttpHeaders, redactLogSink)', () => {
  it('constructs and distinguishes ok and err Result values', () => {
    const a = ok(42);
    const b = err('boom');
    expect(a).toEqual({ ok: true, value: 42 });
    expect(b).toEqual({ ok: false, error: 'boom' });
    expect(isResult(a)).toBe(true);
    expect(isResult(b)).toBe(true);
    expect(isResult({ ok: true })).toBe(false);
    expect(isResult(null)).toBe(false);

    type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
    const _infallibleCollapses: IsExact<Result<string, never>, Ok<string>> = true;
    const _falliblePreservesBoth: IsExact<Result<string, Error>, Ok<string> | Err<Error>> = true;
    void _infallibleCollapses;
    void _falliblePreservesBoth;

    const infallible: Result<string, never> = ok('always-ok');
    expect(infallible.value).toBe('always-ok');

    const _checkFallibleNarrowing = (fallible: Result<string, Error>): string => {
      // @ts-expect-error Result<string, Error> still includes Err<Error> and requires narrowing before reading .value
      const _unguarded: string = fallible.value;
      void _unguarded;
      return fallible.ok ? fallible.value : fallible.error.message;
    };
    void _checkFallibleNarrowing;
  });

  it('keeps ok() pure and requires explicit carryResources when wrapping a Stream inside Result', async () => {
    const space = defineSpace<
      Record<never, never>,
      {
        direct: Result<Stream<string, never>, string>;
        nested: Result<{ readonly stream: Stream<string, never> }, string>;
      }
    >();

    const uncarried = compile(compose({
      name: 'ok-uncarried-rejects',
      spaces: [space],
      request: {},
      response: { direct: required, nested: required },
      stages: [defineTerminal({
        name: 'emit-uncarried',
        response: {
          direct: required<Result<Stream<string, never>, string>>(),
          nested: required<Result<{ readonly stream: Stream<string, never> }, string>>(),
        },
        execute: async (_req, scope) => {
          const directStream = createStream(scope, async function* () {
            yield ok('direct-item');
          });
          const nestedStream = createStream(scope, async function* () {
            yield ok('nested-item');
          });
          return {
            direct: ok(directStream),
            nested: ok({ stream: nestedStream }),
          };
        },
      })],
    }));

    const uncarriedBg: Promise<unknown>[] = [];
    const uncarriedHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { uncarriedBg.push(p); } });
    const uncarriedCall = uncarriedHost.run(uncarried, {}, {});
    await expect(uncarriedCall).rejects.toThrow(/Undeclared resource discovered inside value/);
    uncarriedHost.cancel(uncarriedCall);
    uncarriedHost.close();
    await Promise.allSettled(uncarriedBg);

    const compiled = compile(compose({
      name: 'ok-resource-carry',
      spaces: [space],
      request: {},
      response: { direct: required, nested: required },
      stages: [defineTerminal({
        name: 'emit-streams',
        response: {
          direct: required<Result<Stream<string, never>, string>>(),
          nested: required<Result<{ readonly stream: Stream<string, never> }, string>>(),
        },
        execute: async (_req, scope) => {
          const directStream = createStream(scope, async function* () {
            yield ok('direct-item');
          });
          const nestedStream = createStream(scope, async function* () {
            yield ok('nested-item');
          });
          return {
            direct: carryResources(ok(directStream), directStream),
            nested: carryResources(ok({ stream: nestedStream }), nestedStream),
          };
        },
      })],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(compiled, {}, {});
    const res = await call;

    const directItems: string[] = [];
    expect(res.direct.ok).toBe(true);
    if (res.direct.ok) {
      for await (const item of host.open(res.direct.value)) {
        directItems.push(item.value);
      }
    }

    const nestedItems: string[] = [];
    expect(res.nested.ok).toBe(true);
    if (res.nested.ok) {
      for await (const item of host.open(res.nested.value.stream)) {
        nestedItems.push(item.value);
      }
    }

    host.cancel(call);
    host.close();
    expect(directItems).toEqual(['direct-item']);
    expect(nestedItems).toEqual(['nested-item']);
  });

  it('redacts Secret across string, JSON, and inspect while confining unwrapping strictly to unwrapSecret', () => {
    const token = secret('sk-live-secret-123');

    expect(isSecret(token)).toBe(true);
    expect(isSecret('plain')).toBe(false);
    expect(isSecret({ toString: () => '[REDACTED]' })).toBe(false);
    expect('unwrap' in token.constructor).toBe(false);
    expect('map' in token).toBe(false);

    expect(unwrapSecret(token)).toBe('sk-live-secret-123');
    expect(unwrapSecret('plain')).toBe('plain');

    expect(token.toString()).toBe('[REDACTED]');
    expect(`${token}`).toBe('[REDACTED]');
    expect(JSON.stringify({ auth: token })).toBe('{"auth":"[REDACTED]"}');
    expect((token as unknown as Record<symbol, () => string>)[INSPECT_CUSTOM]!()).toBe('[REDACTED]');
    expect(Object.keys(token)).toEqual([]);
  });

  it('manipulates HttpHeaders immutably, case-insensitively, and rejects Secret reads on plain accessors', () => {
    const auth = secret('Bearer secret-token');
    const initial: HttpHeaders = [
      ['Authorization', auth],
      ['X-Custom', 'plain-value'],
      ['Set-Cookie', 'a=1'],
      ['set-cookie', 'b=2'],
    ];

    expect(hasHeader(initial, 'authorization')).toBe(true);
    expect(hasHeader(initial, 'missing')).toBe(false);
    expect(() => getHeader(initial, 'AUTHORIZATION')).toThrow(TypeError);
    expect(() => getHeaders(initial, 'authorization')).toThrow(TypeError);
    expect(() => headersToPlainEntries(initial)).toThrow(TypeError);
    expect(getHeader(initial, 'x-custom')).toBe('plain-value');
    expect(getHeaders(initial, 'SET-COOKIE')).toEqual(['a=1', 'b=2']);

    const replaced = setHeader(initial, 'set-cookie', 'only=1');
    expect(getHeaders(replaced, 'set-cookie')).toEqual(['only=1']);
    expect(replaced.find(([name]) => name.toLowerCase() === 'authorization')?.[1]).toBe(auth);

    const added = setHeader(initial, 'Content-Type', 'application/json');
    expect(getHeader(added, 'content-type')).toBe('application/json');

    const deleted = deleteHeader(initial, 'set-cookie');
    expect(hasHeader(deleted, 'set-cookie')).toBe(false);
    expect(deleted.length).toBe(2);

    const filtered = filterHeaders(initial, name => name.toLowerCase() !== 'authorization');
    expect(hasHeader(filtered, 'authorization')).toBe(false);
    expect(getHeaders(filtered, 'set-cookie')).toEqual(['a=1', 'b=2']);
    expect(headersToPlainEntries(filtered)).toEqual([
      ['X-Custom', 'plain-value'],
      ['Set-Cookie', 'a=1'],
      ['set-cookie', 'b=2'],
    ]);

    const webHeaders = new Headers();
    webHeaders.set('content-type', 'application/json');
    webHeaders.append('set-cookie', 'a=1; Path=/');
    webHeaders.append('set-cookie', 'b=2; Path=/');
    const converted = headersFromWebHeaders(webHeaders);
    expect(getHeader(converted, 'content-type')).toBe('application/json');
    expect(getHeaders(converted, 'set-cookie')).toEqual(['a=1; Path=/', 'b=2; Path=/']);
  });

  it('redacts Secret values in scope.log entries, preserves error identity, distinguishes DAG from cycles, and routes background errors through createHostScope', async () => {
    const space = defineSpace<{ token: ReturnType<typeof secret<string>> }, { ok: boolean }>();
    const cause = new Error('root-cause');
    const boom = new Error('outer-error', { cause });
    const bgBoom = new Error('detached-boom');
    const thrownPlainObject = { code: 'E_UPSTREAM', status: 502 };
    const sharedDagNode = { id: 1, tag: 'shared' };
    const cyclicNode: Record<string, unknown> = { label: 'loop' };
    cyclicNode.self = cyclicNode;

    const tail = defineTerminal({
      name: 'logger-stage',
      request: { token: required<Secret<string>>() },
      response: { ok: required<boolean>() },
      execute: async (req, scope) => {
        scope.log.info('handling request', {
          token: req.token,
          nested: { auth: req.token, items: [req.token, 'visible'] },
          dag: { first: sharedDagNode, second: sharedDagNode },
          cycle: cyclicNode,
        });
        scope.log.error('reported error', boom, { credential: req.token });
        scope.log.error('reported plain object error', thrownPlainObject);
        scope.detach(() => { throw bgBoom; });
        return { ok: true };
      },
    });

    const compiled = compile(compose({
      name: 'logger-demo',
      spaces: [space],
      request: { token: required },
      response: { ok: required },
      stages: [tail],
    }));

    const logs: LogEntry[] = [];
    const bg: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      onLog: entryLog => { logs.push(entryLog); },
    });

    const call = host.run(compiled, { token: secret('top-secret') }, {});
    await call;
    host.cancel(call);
    host.close();
    await Promise.allSettled(bg);

    expect(logs).toHaveLength(4);
    expect(logs[0]?.stage).toBe('logger-stage');
    expect(logs[0]?.fields).toEqual({
      token: '[REDACTED]',
      nested: { auth: '[REDACTED]', items: ['[REDACTED]', 'visible'] },
      dag: { first: { id: 1, tag: 'shared' }, second: { id: 1, tag: 'shared' } },
      cycle: { label: 'loop', self: '[Circular]' },
    });
    expect(logs[1]?.stage).toBe('logger-stage');
    expect(logs[1]?.error).toBe(boom);
    expect((logs[1]?.error as Error).cause).toBe(cause);
    expect(logs[1]?.fields).toEqual({
      credential: '[REDACTED]',
    });
    expect(logs[2]?.stage).toBe('logger-stage');
    expect(logs[2]?.error).toBe(thrownPlainObject);
    expect(logs[2]?.fields).toBeUndefined();
    expect(logs[3]?.stage).toBe('pipeline:host');
    expect(logs[3]?.error).toBe(bgBoom);
    expect(logs[3]?.message).toBe('Background detached worker failed');
  });
});
