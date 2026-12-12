import { afterEach, expect, test, vi } from 'vitest';

import { createScheduledRuntimeLocationResolver, parseTraceColo } from '../src/runtime-location.ts';

afterEach(() => vi.restoreAllMocks());

test('parseTraceColo extracts and uppercases the colo line across line endings', () => {
  expect(parseTraceColo('fl=581f175\nh=one.one.one.one\ncolo=hkg\nloc=HK\n')).toBe('HKG');
  expect(parseTraceColo('h=one.one.one.one\r\ncolo=SJC\r\n')).toBe('SJC');
  expect(parseTraceColo('fl=581f175\nloc=HK\n')).toBeNull();
  expect(parseTraceColo('colo=\n')).toBeNull();
  expect(parseTraceColo('colo=bad colo\n')).toBeNull();
});

test('resolve caches the discovered colo for subsequent scheduled ticks in the isolate', async () => {
  const calls: Array<{ url: string; hasSignal: boolean }> = [];
  const resolve = createScheduledRuntimeLocationResolver(async (url, init) => {
    calls.push({ url, hasSignal: init.signal instanceof AbortSignal });
    return new Response('fl=581f175\ncolo=hkg\nloc=HK\n');
  });

  await expect(resolve()).resolves.toBe('HKG');
  await expect(resolve()).resolves.toBe('HKG');
  expect(calls).toEqual([{ url: 'https://one.one.one.one/cdn-cgi/trace', hasSignal: true }]);
});

test('probe failures log, cancel unread bodies, return null, and retry on later ticks', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let cancelled = false;
  const responses: Array<() => Promise<Response>> = [
    async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { status: 503 }),
    async () => { throw new Error('network down'); },
    async () => new Response('fl=581f175\nloc=HK\n'),
    async () => new Response('x'.repeat(5_000)),
    async () => new Response('colo=SIN\n'),
  ];
  let attempt = 0;
  const resolve = createScheduledRuntimeLocationResolver(() => responses[attempt++]!());

  await expect(resolve()).resolves.toBeNull();
  expect(cancelled).toBe(true);
  await expect(resolve()).resolves.toBeNull();
  await expect(resolve()).resolves.toBeNull();
  await expect(resolve()).resolves.toBeNull();
  await expect(resolve()).resolves.toBe('SIN');
  await expect(resolve()).resolves.toBe('SIN');
  expect(attempt).toBe(5);
  expect(warn).toHaveBeenCalledTimes(4);
});
