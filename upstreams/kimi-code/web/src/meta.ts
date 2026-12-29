import { kimiCodeAccount, kimiCodeAccountName, kimiCodePlanLabel, readKimiCodeWindows, type KimiCodeRecord } from './account';
import kimiIconUrl from './assets/kimi.svg?no-inline';
import { KIMI_CODE_WINDOW_SECONDS, readKimiCodeUsage, resolveUpstreamMetricDisplays } from '@floway-dev/upstream-kimi-code-shared';
import {
  meterDetail,
  shownPercent,
  trimApiKeyConfig,
  windowLengthLabel,
  withApiKeyField,
  type UpstreamWebRegistration,
} from '@floway-dev/upstream-web';
import { adaptiveTimeParts } from '@floway-dev/web-lib';

const KIMI_CODE_METRIC_LABEL_KEYS = [
  'monitoring.upstreams.series.monthlyRemaining',
  'monitoring.upstreams.series.monthlyUsage',
  'monitoring.upstreams.series.remaining',
  'monitoring.upstreams.series.usage',
] as const;

export const kimiCodeWebMeta = {
  kind: 'kimi-code',
  catalogMode: 'remote',
  defaultName: 'Kimi Code',
  displayName: 'Kimi Code',
  icon: { kind: 'svg', url: kimiIconUrl, maskSize: '85% 85%' },
  supportsUsageRefresh: true,
  upstreamIdField: { visible: false },
  formatSummary: (record, t) => {
    const account = kimiCodeAccount(record);
    return account ? kimiCodeAccountName(account) : t(`upstreamVendors.kimi-code.editor.regions.${record.config.region}`);
  },
  formatPlanLabel: kimiCodePlanLabel,
  buildSignals: (record, { locale, now, quotaDisplay, t }) => {
    const observation = record.state?.usageProbe?.observation ?? null;
    if (observation === null) return [];
    return readKimiCodeWindows(readKimiCodeUsage(observation.data)).map(window => {
      // The monthly window reports a reset time but not its duration, so display
      // its reset timing without inventing a length.
      const label = window.id === 'monthly'
        ? (() => {
            const parts = adaptiveTimeParts(window.resetsAt, locale, { now, direction: 'any' });
            return parts.isRelative ? parts.text : t('upstreamWeb.signals.until', { date: parts.text });
          })()
        : windowLengthLabel(KIMI_CODE_WINDOW_SECONDS[window.id] / 60, locale);
      return {
        key: window.id,
        percent: window.percent,
        value: shownPercent(t, window.percent, quotaDisplay),
        label,
        detail: meterDetail(t, label, window.percent, quotaDisplay, window.resetsAt, observation.fetchedAt, locale),
      };
    });
  },
  cloneForCopy: (source, base) => ({
    ...base,
    kind: 'kimi-code',
    config: structuredClone(source.config),
    state: null,
  }),
  prepareFormConfig: record => withApiKeyField(record.config),
  normalizeSubmitConfig: trimApiKeyConfig,
  resolveMetricDisplays: resolveUpstreamMetricDisplays,
  metricLabelKeys: KIMI_CODE_METRIC_LABEL_KEYS,
} as const satisfies Omit<
  UpstreamWebRegistration<'kimi-code', KimiCodeRecord>,
  'ConfigSection' | 'ApiPathsSection'
>;
