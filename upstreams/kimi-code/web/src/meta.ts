import { kimiCodeAccount, kimiCodeAccountName, kimiCodePlanLabel, readKimiCodeWindows, type KimiCodeRecord } from './account';
import kimiIconUrl from './assets/kimi.svg?no-inline';
import { KIMI_CODE_WINDOW_SECONDS, readKimiCodeUsage, resolveUpstreamMetricDisplays } from '@floway-dev/upstream-kimi-code-shared';
import {
  trimApiKeyConfig,
  windowLengthLabel,
  withApiKeyField,
  type UpstreamWebRegistration,
} from '@floway-dev/upstream-web';
import { meterSignal, resetUntilLabel } from '@floway-dev/upstream-web/vendor';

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
  buildSignals: (record, ctx) => {
    const observation = record.state?.usageProbe?.observation ?? null;
    if (observation === null) return [];
    return readKimiCodeWindows(readKimiCodeUsage(observation.data)).map(window =>
      meterSignal(ctx, {
        key: window.id,
        percent: window.percent,
        // Monthly observations only report their reset time, not the length of the window.
        label: window.id === 'monthly'
          ? resetUntilLabel(window.resetsAt, ctx)
          : windowLengthLabel(KIMI_CODE_WINDOW_SECONDS[window.id] / 60, ctx.locale),
        resetAt: window.resetsAt,
        observedAt: observation.fetchedAt,
      }));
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
