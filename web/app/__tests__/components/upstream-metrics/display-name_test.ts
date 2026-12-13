import { afterEach, expect, it } from 'vitest';

import type { UpstreamMetricsMetadata } from '../../../src/components/upstream-metrics/data';
import { resolveUpstreamMetricDisplays } from '../../../src/components/upstream-metrics/display-name';
import { i18n, setLanguage } from '../../../src/i18n';
import type { TFunction } from '../../../src/i18n/translation';
import { normalizeUpstreamMetricIdentity, resolveUpstreamMetricDisplaySeries } from '@floway-dev/upstream-shared';
import {
  createMockUpstreamWebRegistration,
  withMockUpstreamWebRegistrations,
} from '@floway-dev/upstream-web/testing';

const t = i18n.t.bind(i18n) as unknown as TFunction;
const upstream = (kind: UpstreamMetricsMetadata['kind'], id = 'up-1'): UpstreamMetricsMetadata => ({ id, kind, name: 'Seat', hue: 210 });

afterEach(() => setLanguage('en'));

it('renders undecoded identities as unitless raw series when a registration provides no decoder', () => {
  const registrations = [
    createMockUpstreamWebRegistration('copilot'),
    createMockUpstreamWebRegistration('claude-code'),
    createMockUpstreamWebRegistration('azure'),
  ];

  withMockUpstreamWebRegistrations(registrations, () => {
    for (const [kind, identity, name] of [
      ['copilot', { name: 'quota.overage', labels: { quota: 'chat "beta"', limit: 456, shared: true, scope: null } }, 'quota.overage{limit=456,quota="chat \\"beta\\"",scope=null,shared=true}'],
      ['claude-code', { name: 'quota.utilization', labels: { quota: 'five_hour', region: 'us' } }, 'quota.utilization{quota="five_hour",region="us"}'],
      ['azure', { name: 'tokens.remaining', labels: {} }, 'tokens.remaining'],
    ] as const) {
      const sample = { ...normalizeUpstreamMetricIdentity(identity.name, identity.labels), timestamp: 1_000, value: 25 };
      const display = resolveUpstreamMetricDisplays(upstream(kind), [sample], t, { quotaDisplay: 'remaining' })[0]!.display;
      expect(display).toMatchObject({ name, unit: 'none', windowSeconds: null, emptyValue: null, form: 'line' });
      expect(display.toDisplayValue(123.5)).toBe(123.5);
    }
  });
});

it('localizes metric label keys declared by the owning registration and rejects undeclared keys', () => {
  const sample = { ...normalizeUpstreamMetricIdentity('quota.remaining', {}), timestamp: 1_000, value: 25 };
  const validRegistration = createMockUpstreamWebRegistration('custom', {
    metricLabelKeys: ['monitoring.upstreams.series.remaining'],
    resolveMetricDisplays: (samples, options) => resolveUpstreamMetricDisplaySeries(samples, options, () => ({
      name: 'remaining',
      labelKey: 'monitoring.upstreams.series.remaining',
      unit: 'percent',
      axisPriority: 1,
      windowSeconds: 5 * 3_600,
      emptyValue: null,
      form: 'line',
      toDisplayValue: value => value,
    })),
  });

  withMockUpstreamWebRegistrations([validRegistration], () => {
    const resolved = resolveUpstreamMetricDisplays(upstream('custom'), [sample], t, { quotaDisplay: 'remaining' });
    expect(resolved[0]!.display.name).toBe('5-hour remaining');
  });

  const undeclaredRegistration = createMockUpstreamWebRegistration('custom', {
    metricLabelKeys: [],
    resolveMetricDisplays: (samples, options) => resolveUpstreamMetricDisplaySeries(samples, options, () => ({
      name: 'remaining',
      labelKey: 'monitoring.upstreams.series.undeclared',
      unit: 'percent',
      axisPriority: 1,
      windowSeconds: null,
      emptyValue: null,
      form: 'line',
      toDisplayValue: value => value,
    })),
  });

  withMockUpstreamWebRegistrations([undeclaredRegistration], () => {
    expect(() => resolveUpstreamMetricDisplays(upstream('custom'), [sample], t, { quotaDisplay: 'remaining' }))
      .toThrow('Unknown upstream metric label key: monitoring.upstreams.series.undeclared');
  });
});
