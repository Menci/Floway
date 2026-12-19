import type { TFunction } from '../../i18n/translation';
import { upstreamWebRegistry } from '../../upstreams';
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
// resolver may emit; this boundary validates every open key against the
// registered set so an unknown key fails loudly instead of rendering verbatim.
const knownMetricLabelKeys = (): ReadonlySet<string> =>
  new Set(upstreamWebRegistry.list().flatMap(registration => registration.metricLabelKeys ?? []));

const translatedKey = (key: string): string => {
  if (!knownMetricLabelKeys().has(key)) throw new TypeError(`Unknown upstream metric label key: ${key}`);
  return key;
};

const decodeUpstreamMetrics = (
  kind: UpstreamMetricsMetadata['kind'],
  samples: readonly UpstreamMetricSample[],
  options: UpstreamMetricDisplayOptions,
  registration?: AnyUpstreamWebRegistration,
): UpstreamMetricDisplaySeries[] => {
  const resolver = (registration ?? upstreamWebRegistry.find(kind))?.resolveMetricDisplays;
  return resolver !== undefined
    ? resolver(samples, options)
    : resolveUpstreamMetricDisplaySeries(samples, options, () => null);
};

export const upstreamMetricDisplayName = (
  display: Pick<UpstreamMetricDisplay, 'name' | 'labelKey' | 'labelValues' | 'windowSeconds'>,
  t: TFunction,
): string => {
  if (display.windowSeconds === null) {
    return display.labelKey === null ? display.name : t(translatedKey(display.labelKey), display.labelValues);
  }
  const seconds = display.windowSeconds;
  const window = seconds % 86_400 === 0 ? t('monitoring.upstreams.windows.days', { count: seconds / 86_400 })
    : seconds % 3_600 === 0 ? t('monitoring.upstreams.windows.hours', { count: seconds / 3_600 })
      : seconds % 60 === 0 ? t('monitoring.upstreams.windows.minutes', { count: seconds / 60 })
        : t('monitoring.upstreams.windows.seconds', { count: seconds });
  return display.labelKey === null
    ? display.name === '' ? window : t('monitoring.upstreams.series.window', { name: display.name, window })
    : t(translatedKey(display.labelKey), { ...display.labelValues, window });
};

export const resolveUpstreamMetricDisplays = (
  upstream: UpstreamMetricsMetadata,
  samples: readonly UpstreamMetricSample[],
  t: TFunction,
  options: UpstreamMetricDisplayOptions,
  registration?: AnyUpstreamWebRegistration,
): ResolvedUpstreamMetricDisplaySeries[] => decodeUpstreamMetrics(upstream.kind, samples, options, registration).map(series => ({
  ...series,
  display: { ...series.display, name: upstreamMetricDisplayName(series.display, t) },
}));
