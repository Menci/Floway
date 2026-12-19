import { afterEach, expect, test, vi } from 'vitest';

import { loadWithResetCycles, resetRangeAt } from '../../../src/components/monitoring/reset-cycles';
import { resetHistory } from './reset-fixture';

const loadedAt = Date.UTC(2026, 9, 10, 14, 30);
afterEach(() => vi.unstubAllGlobals());

test('a newly observed reset advances the current cycle but leaves the applied historical cycle fixed', async () => {
  const history = resetHistory(loadedAt);
  const [metric] = history.metrics;
  const nextStart = loadedAt + 60_000;
  const previous = resetRangeAt(history.upstreamId, metric!, 1)!;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
    return Response.json({
      ...history, metrics: [],
      cycle: url.searchParams.has('current') ? { start: nextStart, end: null } : { start: previous.start, end: previous.end },
    });
  }));
  const load = vi.fn(async range => range);
  const signal = new AbortController().signal;
  const current = await loadWithResetCycles(history.upstreamId, resetRangeAt(history.upstreamId, metric!, 0)!, nextStart + 1, signal, load);
  expect(current.range).toMatchObject({ start: nextStart, end: null });
  expect(current.data).toBe(current.range);

  const historical = await loadWithResetCycles(history.upstreamId, previous, nextStart + 1, signal, load);
  expect(historical.range).toBe(previous);
  expect(historical.data).toBe(previous);
});

test('a history request failure cannot silently substitute a calendar range', async () => {
  const history = resetHistory(loadedAt);
  const range = resetRangeAt(history.upstreamId, history.metrics[0]!, 0)!;
  const fetchHistory = vi.fn(async () => Response.json({ error: 'History unavailable' }, { status: 500 }));
  vi.stubGlobal('fetch', fetchHistory);
  const signal = new AbortController().signal;
  const load = vi.fn(async () => 'observations');
  await expect(loadWithResetCycles(history.upstreamId, range, loadedAt, signal, load)).resolves.toMatchObject({
    data: null, range, error: { message: 'History unavailable' },
  });
  expect(load).not.toHaveBeenCalled();
  await expect(loadWithResetCycles(history.upstreamId, '7d', loadedAt, signal, load)).resolves.toMatchObject({
    data: 'observations', range: '7d', error: null,
  });
  expect(fetchHistory).toHaveBeenCalledTimes(1);
});

test('switching upstream discards the previous cycle without requesting its history', async () => {
  const history = resetHistory(loadedAt);
  const range = resetRangeAt(history.upstreamId, history.metrics[0]!, 0)!;
  const fetchHistory = vi.fn();
  vi.stubGlobal('fetch', fetchHistory);
  const load = vi.fn(async () => 'observations');
  const result = await loadWithResetCycles('up-2', range, loadedAt, new AbortController().signal, load);
  expect(fetchHistory).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledWith('today');
  expect(result).toEqual({ data: 'observations', range: 'today', error: null });
});
