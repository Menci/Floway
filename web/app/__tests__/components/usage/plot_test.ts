import { describe, expect, it } from 'vitest';

import type { ChartBucket } from '../../../src/components/monitoring/dashboard-time';
import { buildSearchChart, buildTokenChart, summarizeCounters } from '../../../src/components/usage/plot';
import type { ChartPlot, DisplayUsageRecord } from '../../../src/components/usage/types';

const areaPlot = (plot: ChartPlot) => {
  if (plot.form !== 'area') throw new Error(`expected an area plot, got ${plot.form}`);
  return plot.data;
};

const RECORD_HOUR = '2026-07-28T04';
const bucket: ChartBucket = {
  key: RECORD_HOUR,
  label: '12:00 - 13:00',
  date: new Date(`${RECORD_HOUR}:00:00.000Z`),
  start: Date.parse(`${RECORD_HOUR}:00:00.000Z`),
  end: Date.parse(`${RECORD_HOUR}:00:00.000Z`) + 3_600_000,
};

const record = (metrics: DisplayUsageRecord['metrics'], group = 'key-1'): DisplayUsageRecord => ({
  bucket: bucket.key,
  group,
  requests: 1,
  metrics,
  cost: null,
});

const settings = {
  totals: [],
  mergeModels: false,
  foldSmallSeries: false,
  hidden: new Set<string>(),
  otherLabel: 'Other',
  range: 'today',
  buckets: [bucket],
} satisfies Partial<Parameters<typeof buildTokenChart>[0]>;

const chart = (metrics: DisplayUsageRecord['metrics']) => buildTokenChart({
  ...settings,
  records: [record(metrics)],
  dimensionOptions: [{ value: 'key-1', label: 'Key 1' }],
  metric: 'cachedRate',
});

describe('cost chart series', () => {
  it('does not turn unavailable pricing into measured zero cost', () => {
    const model = buildTokenChart({
      ...settings,
      records: [record({ input_tokens: '10' })],
      dimensionOptions: [{ value: 'key-1', label: 'Key 1' }],
      metric: 'cost',
    });
    expect(areaPlot(model.plot).lineChartData![0]!.data).toEqual([]);
  });
});

describe('series identity', () => {
  it('rejects a series group missing from the overview dimension values', () => {
    expect(() => buildTokenChart({
      ...settings,
      records: [record({ input_tokens: '1' }, 'missing')],
      dimensionOptions: [{ value: 'known', label: 'Known' }],
      metric: 'total',
    })).toThrow(TypeError);
  });
});

describe('bucket callout figures', () => {
  const metrics = {
    input_tokens: '20',
    input_cache_read_tokens: '300',
    input_cache_write_tokens: '4000',
    input_image_tokens: '50000',
    output_tokens: '600000',
    output_image_tokens: '7000000',
  } as const;
  const counters = chart(metrics).details.get(bucket.key)!.get('key-1')!;

  it('adds the disjoint counters instead of joining them', () => {
    expect(summarizeCounters(counters)).toMatchObject({
      prompt: '54320',
      prefill: '54020',
      output: '7600000',
      total: '7654320',
    });
  });

  it('aggregates hit rates across visible model variants while retaining exact summary totals', () => {
    const model = buildTokenChart({
      ...settings,
      mergeModels: true,
      hidden: new Set(['hidden']),
      metric: 'cachedRate',
      records: [
        record({ input_tokens: '1', input_cache_read_tokens: '9' }, 'vendor/Test'),
        record({ input_tokens: '500', input_cache_read_tokens: '500' }, 'test'),
        record({ input_tokens: '123' }, 'hidden'),
      ],
      dimensionOptions: ['vendor/Test', 'test', 'hidden'].map(value => ({ value, label: value })),
    });
    expect(model.summary.prompt).toBe('1010');
    expect(model.summary.cacheRead).toBe('509');
    const series = model.plot.data.lineChartData?.find(item => item.legend === 'test');
    expect(series?.data[0]?.y).toBe(509 / 1010 * 100);
  });

  it('weighs cachedRate legend ranking by prompt tokens rather than hit ratio', () => {
    const model = buildTokenChart({
      ...settings,
      records: [
        record({ input_tokens: '1', input_cache_read_tokens: '9' }, 'tiny-100pct'),
        record({ input_tokens: '500', input_cache_read_tokens: '500' }, 'large-50pct'),
      ],
      dimensionOptions: [
        { value: 'tiny-100pct', label: 'Tiny' },
        { value: 'large-50pct', label: 'Large' },
      ],
      metric: 'cachedRate',
    });
    expect(model.weights.get('large-50pct')).toBe(1000);
    expect(model.weights.get('tiny-100pct')).toBe(10);
  });
});

describe('search chart', () => {
  const searchRecord = (backend: string, requests: number, keyId = 'key-1', keyName = 'Key 1') => ({
    backend,
    keyId,
    keyName,
    hour: RECORD_HOUR,
    requests,
  });
  const searchChart = (records: ReturnType<typeof searchRecord>[]) => buildSearchChart({
    search: { records, keys: [{ id: 'key-1', name: 'Key 1' }] },
    range: 'today',
    buckets: [bucket],
    foldSmallSeries: false,
    hidden: new Set(),
    otherLabel: 'Other',
  });

  it('plots recorded traffic from every backend, not just the configured one', () => {
    const chart = searchChart([searchRecord('tavily', 3), searchRecord('microsoft-web-iq', 4)]);
    expect(chart.backends).toEqual(['microsoft-web-iq', 'tavily']);
    expect(chart.entries.map(entry => entry.label)).toEqual(['Key 1']);
    expect(areaPlot(chart.plot).lineChartData![0]!.data).toEqual([expect.objectContaining({ y: 7 })]);
  });

  it('folds minor search series into Other and excludes individually hidden members from the plotted sum', () => {
    const records = [
      searchRecord('tavily', 10_000, 'big', 'Big Key'),
      searchRecord('tavily', 30, 'minor-a', 'Minor A'),
      searchRecord('tavily', 20, 'minor-b', 'Minor B'),
    ];
    const keys = [
      { id: 'big', name: 'Big Key' },
      { id: 'minor-a', name: 'Minor A' },
      { id: 'minor-b', name: 'Minor B' },
    ];
    const partial = buildSearchChart({
      search: { records, keys },
      range: 'today',
      buckets: [bucket],
      foldSmallSeries: true,
      hidden: new Set(['minor-a']),
      otherLabel: 'Other',
    });
    expect(partial.other?.members.map(member => member.id)).toEqual(['minor-a', 'minor-b']);
    const otherPlotSeries = areaPlot(partial.plot).lineChartData!.find(series => series.legend === 'Other');
    expect(otherPlotSeries?.data).toEqual([expect.objectContaining({ y: 20 })]);

    const allOtherHidden = buildSearchChart({
      search: { records, keys },
      range: 'today',
      buckets: [bucket],
      foldSmallSeries: true,
      hidden: new Set(['minor-a', 'minor-b']),
      otherLabel: 'Other',
    });
    expect(areaPlot(allOtherHidden.plot).lineChartData!.find(series => series.legend === 'Other')).toBeUndefined();
  });
});
