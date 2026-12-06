import { describe, expect, it } from 'vitest';

import {
  compile,
  createHostScope,
  createLogger,
  defineSpace,
  deleteHeader,
  err,
  filterHeaders,
  getHeader,
  getHeaders,
  hasHeader,
  headersToPlainEntries,
  isResult,
  isSecret,
  ok,
  required,
  secret,
  setHeader,
  withStageLogger,
} from '../src/index.ts';
import type { HttpHeaders, LogEntry, LoggedServices } from '../src/index.ts';
import { unwrapSecret } from '../src/transport.ts';

const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

describe('Floway pipeline adapters (Result, Secret, HttpHeaders, Logger, withStageLogger)', () => {
  it('constructs and distinguishes ok and err Result values', () => {
    const a = ok(42);
    const b = err('boom');
    expect(a).toEqual({ ok: true, value: 42 });
    expect(b).toEqual({ ok: false, error: 'boom' });
    expect(isResult(a)).toBe(true);
    expect(isResult(b)).toBe(true);
    expect(isResult({ ok: true })).toBe(false);
    expect(isResult(null)).toBe(false);
  });

  it('preserves secrecy through Secret.map and redacts across string, JSON, and inspect', () => {
    const token = secret('sk-live-secret-123');
    const bearer = token.map(value => `Bearer ${value}`);

    expect(isSecret(token)).toBe(true);
    expect(isSecret(bearer)).toBe(true);
    expect(isSecret('plain')).toBe(false);
    expect(isSecret({ toString: () => '[REDACTED]' })).toBe(false);

    expect(unwrapSecret(token)).toBe('sk-live-secret-123');
    expect(unwrapSecret(bearer)).toBe('Bearer sk-live-secret-123');
    expect(unwrapSecret('plain')).toBe('plain');

    expect(token.toString()).toBe('[REDACTED]');
    expect(`${bearer}`).toBe('[REDACTED]');
    expect(JSON.stringify({ auth: bearer })).toBe('{"auth":"[REDACTED]"}');
    expect((bearer as unknown as Record<symbol, () => string>)[INSPECT_CUSTOM]!()).toBe('[REDACTED]');
    expect(Object.keys(bearer)).toEqual([]);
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
  });

  it('redacts Secret values in structured logs via withStageLogger, preserves error identity, distinguishes DAG from cycles, and routes background errors through createHostScope', async () => {
    const space = defineSpace<{ token: ReturnType<typeof secret<string>> }, { ok: boolean }, LoggedServices>();
    const cause = new Error('root-cause');
    const boom = new Error('outer-error', { cause });
    const bgBoom = new Error('detached-boom');
    const thrownPlainObject = { code: 'E_UPSTREAM', status: 502 };
    const sharedDagNode = { id: 1, tag: 'shared' };
    const cyclicNode: Record<string, unknown> = { label: 'loop' };
    cyclicNode.self = cyclicNode;

    const tail = space.defineStage({
      name: 'logger-stage',
      needs: { token: required },
      returns: { ok: required },
      execute: async (facts, scope) => {
        scope.services.log.info('handling request', {
          token: facts.token,
          nested: { auth: facts.token, items: [facts.token, 'visible'] },
          dag: { first: sharedDagNode, second: sharedDagNode },
          cycle: cyclicNode,
        });
        scope.services.log.error('reported error', boom, { credential: facts.token });
        scope.services.log.error('reported plain object error', thrownPlainObject);
        scope.detach(() => { throw bgBoom; });
        return { ok: true };
      },
    });

    const compiled = compile(space.compose('logger-demo', {
      entry: { token: required },
      exit: { ok: required },
      tail,
    }));

    const logs: LogEntry[] = [];
    const bg: Promise<unknown>[] = [];
    const rootLog = createLogger(entryLog => { logs.push(entryLog); });
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      log: rootLog,
    });

    const call = host.run(
      compiled,
      { token: secret('top-secret') },
      { services: { log: rootLog }, deriveServices: withStageLogger },
    );
    await call;
    host.cancel(call);
    host.close();
    await Promise.allSettled(bg);

    expect(logs).toHaveLength(4);
    expect(logs[0]?.fields).toEqual({
      stage: 'logger-stage',
      token: '[REDACTED]',
      nested: { auth: '[REDACTED]', items: ['[REDACTED]', 'visible'] },
      dag: { first: { id: 1, tag: 'shared' }, second: { id: 1, tag: 'shared' } },
      cycle: { label: 'loop', self: '[Circular]' },
    });
    expect(logs[1]?.error).toBe(boom);
    expect((logs[1]?.error as Error).cause).toBe(cause);
    expect(logs[1]?.fields).toEqual({
      stage: 'logger-stage',
      credential: '[REDACTED]',
    });
    expect(logs[2]?.error).toBe(thrownPlainObject);
    expect(logs[2]?.fields).toEqual({ stage: 'logger-stage' });
    expect(logs[3]?.error).toBe(bgBoom);
    expect(logs[3]?.message).toBe('Background detached worker failed');
  });
});
