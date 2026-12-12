import { kimiCodeAccount, kimiCodeAccountName, kimiCodePlanLabel, readKimiCodeWindows, type KimiCodeRecord } from './account';
import kimiIconUrl from './assets/kimi.svg?no-inline';
import { KimiCodeConfig } from './config-section';
import { KimiCodeUsageCard, type KimiCodeUsageRefresh } from './usage-card';
import { KIMI_CODE_WINDOW_SECONDS, readKimiCodeUsage, resolveUpstreamMetricDisplays } from '@floway-dev/upstream-kimi-code-shared';
import {
  defineUpstreamWebPlugin,
  meterDetail,
  shownPercent,
  trimApiKeyConfig,
  windowLengthLabel,
  withApiKeyField,
} from '@floway-dev/upstream-web';
import { shortDate } from '@floway-dev/web-lib';

export {
  kimiCodeAccount,
  kimiCodeAccountName,
  KimiCodeConfig,
  kimiCodePlanLabel,
  KimiCodeUsageCard,
  readKimiCodeWindows,
  type KimiCodeRecord,
  type KimiCodeUsageRefresh,
};

const KIMI_CODE_METRIC_LABEL_KEYS = [
  'monitoring.upstreams.series.monthlyRemaining',
  'monitoring.upstreams.series.monthlyUsage',
  'monitoring.upstreams.series.remaining',
  'monitoring.upstreams.series.usage',
] as const;

export const kimiCodeWebPlugin = defineUpstreamWebPlugin<KimiCodeRecord>()({
  kind: 'kimi-code',
  defaultName: 'Kimi Code',
  displayName: 'Kimi Code',
  icon: { kind: 'svg', url: kimiIconUrl, maskSize: '85% 85%' },
  supportsUsageRefresh: true,
  upstreamIdField: { visible: false },
  formatSummary: (record, t) => {
    const account = record.state?.accountProbe?.observation?.data;
    return account ? kimiCodeAccountName(account) : t(`upstreams.editor.kimiCode.regions.${record.config.region}`);
  },
  formatPlanLabel: kimiCodePlanLabel,
  buildSignals: (record, { locale, quotaDisplay, t }) => {
    const observation = record.state?.usageProbe?.observation ?? null;
    if (observation === null) return [];
    return readKimiCodeWindows(readKimiCodeUsage(observation.data)).map(window => {
      // The monthly window reports a reset time but not its duration, so display
      // its end date without inventing a length.
      const label = window.id === 'monthly'
        ? t('upstreams.signals.until', { date: shortDate(window.resetsAt, locale) })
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
  ConfigSection: KimiCodeConfig,
});
