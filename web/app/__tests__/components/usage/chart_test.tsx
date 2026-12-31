import { fireEvent, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { ChartBucket } from '../../../src/components/monitoring/dashboard-time';
import { UsageChart } from '../../../src/components/usage/chart';
import { buildTokenChart } from '../../../src/components/usage/plot';
import { renderInApp } from '@floway-dev/web-winui/testing';

afterEach(() => vi.restoreAllMocks());

it('answers the pointer up to the end of the plot, not just up to the last nice tick', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 720, 320));
  const hour = 3_600_000;
  // A window starting off a tick boundary is what separates the last *nice
  // tick* from the end of the axis.
  const base = Date.UTC(2026, 0, 1, 9, 0, 0, 0);
  const buckets: ChartBucket[] = Array.from({ length: 41 }, (_, index) => ({
    key: `bucket-${index}`,
    label: `${index}h`,
    date: new Date(base + index * hour),
    start: base + index * hour,
    end: base + (index + 1) * hour,
  }));
  const chart = buildTokenChart({
    totals: [],
    mergeModels: false,
    foldSmallSeries: false,
    hidden: new Set(),
    otherLabel: 'Other',
    records: buckets.map(bucket => ({ bucket: bucket.key, group: 'key-1', requests: 1, metrics: { input_tokens: '100' }, cost: null })),
    dimensionOptions: [{ value: 'key-1', label: 'Key 1' }],
    metric: 'total',
    range: 'today',
    buckets,
  });
  const view = renderInApp(<UsageChart chart={chart} hidden={new Set()} valueFormatter={String} />);
  const lastPoint = `circle[data-chart-point-time="${buckets.at(-1)!.start}"]`;
  await waitFor(() => expect(view.container.querySelector(lastPoint)).not.toBeNull());
  expect(Number(view.container.querySelector(lastPoint)!.getAttribute('cx'))).toBeCloseTo(720 - 20);

  fireEvent.mouseMove(view.container.querySelector('[data-chart-answers]')!, { clientX: 720 - 20, clientY: 100 });
  const active = [...view.container.querySelectorAll('circle[data-chart-point-active]')];
  expect(active).not.toHaveLength(0);
  expect(active.every(circle => circle.matches(lastPoint))).toBe(true);
});
