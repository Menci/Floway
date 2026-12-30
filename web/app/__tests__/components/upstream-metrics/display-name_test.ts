import { afterEach, expect, it } from 'vitest';

import type { UpstreamMetricsMetadata } from '../../../src/components/upstream-metrics/data';
import { resolveUpstreamMetricDisplays } from '../../../src/components/upstream-metrics/display-name';
import { i18n, setLanguage } from '../../../src/i18n';
import type { TFunction } from '../../../src/i18n/translation';
import { normalizeUpstreamMetricIdentity, resolveUpstreamMetricDisplaySeries } from '@floway-dev/upstream-shared';
import { upstreamVendorLocaleNamespace } from '@floway-dev/upstream-web';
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

it('localizes metric label keys declared by a built-in registration', () => {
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
});

it('resolves plugin-namespaced metricLabelKeys in the plugin vendor namespace, supports shared host keys, and isolates keys per registration', () => {
  const pluginKind = 'acme.plugin:quota';
  const otherPluginKind = 'other.plugin:quota';
  const pluginNs = upstreamVendorLocaleNamespace(pluginKind);

  i18n.addResourceBundle('en', pluginNs, {
    monitoringSeries: {
      tokensRemaining: '{{window}} {{tier}} tokens remaining',
    },
  }, true, true);

  const vendorSample = { ...normalizeUpstreamMetricIdentity('quota.tokens', { tier: 'pro' }), timestamp: 1_000, value: 40 };
  const sharedSample = { ...normalizeUpstreamMetricIdentity('quota.remaining', {}), timestamp: 1_000, value: 25 };

  const pluginRegistration = createMockUpstreamWebRegistration(pluginKind, {
    metricLabelKeys: ['monitoringSeries.tokensRemaining', 'monitoring.upstreams.series.remaining'],
    resolveMetricDisplays: (samples, options) => resolveUpstreamMetricDisplaySeries(samples, options, identity => (
      identity.name === 'quota.tokens'
        ? {
            name: 'tokens',
            labelKey: 'monitoringSeries.tokensRemaining',
            labelValues: { tier: String(identity.labels.tier) },
            unit: 'count',
            axisPriority: 1,
            windowSeconds: 5 * 3_600,
            emptyValue: null,
            form: 'line',
            toDisplayValue: value => value,
          }
        : {
            name: 'remaining',
            labelKey: 'monitoring.upstreams.series.remaining',
            unit: 'percent',
            axisPriority: 1,
            windowSeconds: 5 * 3_600,
            emptyValue: null,
            form: 'line',
            toDisplayValue: value => value,
          }
    )),
  });

  const otherRegistration = createMockUpstreamWebRegistration(otherPluginKind, {
    metricLabelKeys: [],
    resolveMetricDisplays: (samples, options) => resolveUpstreamMetricDisplaySeries(samples, options, () => ({
      name: 'tokens',
      labelKey: 'monitoringSeries.tokensRemaining',
      unit: 'count',
      axisPriority: 1,
      windowSeconds: null,
      emptyValue: null,
      form: 'line',
      toDisplayValue: value => value,
    })),
  });

  const windowLabel = t('monitoring.upstreams.windows.hours', { count: 5 });

  try {
    withMockUpstreamWebRegistrations([pluginRegistration, otherRegistration], () => {
      const resolved = resolveUpstreamMetricDisplays(upstream(pluginKind), [vendorSample, sharedSample], t, { quotaDisplay: 'remaining' });
      expect(resolved[0]!.display.name).toBe(`${windowLabel} pro tokens remaining`);
      expect(resolved[1]!.display.name).toBe(t('monitoring.upstreams.series.remaining', { window: windowLabel }));

      expect(() => resolveUpstreamMetricDisplays(upstream(otherPluginKind), [vendorSample], t, { quotaDisplay: 'remaining' }))
        .toThrow(TypeError);
    });
  } finally {
    i18n.removeResourceBundle('en', pluginNs);
  }
});
