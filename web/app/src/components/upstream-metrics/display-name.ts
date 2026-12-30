import type { TFunction } from '../../i18n/translation';
import { translateUpstreamKey, upstreamWebRegistry } from '../../upstreams';
import type { UpstreamMetricsMetadata } from './data';
import {
  resolveUpstreamMetricDisplaySeries,
  type UpstreamMetricDisplay,
  type UpstreamMetricDisplayOptions,
  type UpstreamMetricDisplaySeries,
  type UpstreamMetricSample,
} from '@floway-dev/upstream-shared';
import type { AnyUpstreamWebRegistration } from '@floway-dev/upstream-web';

export type ResolvedUpstreamMetricDisplay = UpstreamMetricDisplay;

export interface ResolvedUpstreamMetricDisplaySeries extends Omit<UpstreamMetricDisplaySeries, 'display'> {
  display: ResolvedUpstreamMetricDisplay;
}

// Each upstream web registration declares the metric translation keys its shared
// resolver may emit; this boundary validates every open key against the owning
// registration's declared set so an unknown key fails loudly instead of
// rendering verbatim.
const translatedKey = (
  key: string,
  allowedKeys: ReadonlySet<string>,
): string => {
  if (!allowedKeys.has(key)) throw new TypeError(`Unknown upstream metric label key: ${key}`);
  return key;
};

const decodeUpstreamMetrics = (
  samples: readonly UpstreamMetricSample[],
  options: UpstreamMetricDisplayOptions,
  registration?: AnyUpstreamWebRegistration,
): UpstreamMetricDisplaySeries[] => {
  const resolver = registration?.resolveMetricDisplays;
  return resolver !== undefined
    ? resolver(samples, options)
    : resolveUpstreamMetricDisplaySeries(samples, options, () => null);
};

const localizeDisplay = (
  kind: UpstreamMetricsMetadata['kind'],
  display: UpstreamMetricDisplay,
  t: TFunction,
  allowedKeys: ReadonlySet<string>,
): ResolvedUpstreamMetricDisplay => {
  if (display.windowSeconds === null) {
    const name = display.labelKey === null
      ? display.name
      : translateUpstreamKey(kind, translatedKey(display.labelKey, allowedKeys), { t, values: display.labelValues });
    return { ...display, name };
  }
  const seconds = display.windowSeconds;
  const window = seconds % 86_400 === 0 ? t('monitoring.upstreams.windows.days', { count: seconds / 86_400 })
    : seconds % 3_600 === 0 ? t('monitoring.upstreams.windows.hours', { count: seconds / 3_600 })
      : seconds % 60 === 0 ? t('monitoring.upstreams.windows.minutes', { count: seconds / 60 })
        : t('monitoring.upstreams.windows.seconds', { count: seconds });
  const name = display.labelKey === null
    ? display.name === '' ? window : t('monitoring.upstreams.series.window', { name: display.name, window })
    : translateUpstreamKey(kind, translatedKey(display.labelKey, allowedKeys), { t, values: { ...display.labelValues, window } });
  return { ...display, name };
};

export const resolveUpstreamMetricDisplays = (
  upstream: UpstreamMetricsMetadata,
  samples: readonly UpstreamMetricSample[],
  t: TFunction,
  options: UpstreamMetricDisplayOptions,
  registration?: AnyUpstreamWebRegistration,
): ResolvedUpstreamMetricDisplaySeries[] => {
  const resolvedRegistration = registration ?? upstreamWebRegistry.find(upstream.kind);
  const allowedKeys = new Set(resolvedRegistration?.metricLabelKeys ?? []);
  return decodeUpstreamMetrics(samples, options, resolvedRegistration).map(series => ({
    ...series,
    display: localizeDisplay(upstream.kind, series.display, t, allowedKeys),
  }));
};
