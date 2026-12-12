import githubCopilotIconUrl from './assets/githubcopilot.svg?no-inline';
import { CopilotConfig } from './config-section';
import { copilotQuota, copilotQuotaName, formatBucketAmount, readBuckets, shownBuckets, type CopilotQuotaSnapshot, type CopilotRecord, type DeviceFlowStart, type QuotaBucket } from './quota';
import { CopilotQuotaCard } from './quota-card';
import { planLabel as copilotPlanLabel } from './seat';
import { resolveUpstreamMetricDisplays } from '@floway-dev/upstream-copilot-shared';
import { defineUpstreamWebPlugin, meterDetail, shownPercent } from '@floway-dev/upstream-web';
import { shortDate } from '@floway-dev/web-lib';

export {
  CopilotConfig,
  copilotPlanLabel,
  copilotQuota,
  CopilotQuotaCard,
  copilotQuotaName,
  formatBucketAmount,
  readBuckets,
  shownBuckets,
  type CopilotQuotaSnapshot,
  type CopilotRecord,
  type DeviceFlowStart,
  type QuotaBucket,
};

const COPILOT_METRIC_LABEL_KEYS = [
  'monitoring.upstreams.series.copilot.chat.allowance',
  'monitoring.upstreams.series.copilot.chat.remaining',
  'monitoring.upstreams.series.copilot.chat.usage',
  'monitoring.upstreams.series.copilot.completions.allowance',
  'monitoring.upstreams.series.copilot.completions.remaining',
  'monitoring.upstreams.series.copilot.completions.usage',
  'monitoring.upstreams.series.copilot.other.allowance',
  'monitoring.upstreams.series.copilot.other.remaining',
  'monitoring.upstreams.series.copilot.other.usage',
  'monitoring.upstreams.series.copilot.premiumInteractions.allowance',
  'monitoring.upstreams.series.copilot.premiumInteractions.remaining',
  'monitoring.upstreams.series.copilot.premiumInteractions.usage',
] as const;

export const copilotWebPlugin = defineUpstreamWebPlugin<CopilotRecord>()({
  kind: 'copilot',
  defaultName: 'GitHub Copilot',
  displayName: 'Copilot',
  icon: { kind: 'svg', url: githubCopilotIconUrl, maskSize: '100% 100%' },
  isOAuth: true,
  supportsUsageRefresh: true,
  formatSummary: (record, t) => record.config.user.login
    ? `${record.config.githubHost}/${record.config.user.login}`
    : t('upstreams.summary.copilot'),
  formatPlanLabel: copilotPlanLabel,
  buildSignals: (record, { locale, quotaDisplay, t }) => {
    const quota = copilotQuota(record);
    if (quota === null) return [];
    // Only what is capped: the editor card stands a row in for a seat with nothing
    // metered, but a row of readings has nothing to read there. A seat's buckets
    // all reset together, so the date says more here than the bucket's own name
    // would; the name stays in the tooltip. The id is an open string GitHub owns
    // and is never rewritten into a table of ours.
    return readBuckets(quota)
      .filter(bucket => bucket.kind === 'metered')
      .map(bucket => ({
        key: bucket.id,
        percent: bucket.usedPercent,
        value: shownPercent(t, bucket.usedPercent, quotaDisplay),
        label: quota.reset_at == null ? null : t('upstreams.signals.until', { date: shortDate(quota.reset_at, locale) }),
        detail: meterDetail(t, copilotQuotaName(t, bucket.id, 'allowance'), bucket.usedPercent, quotaDisplay, quota.reset_at ?? null, quota.observed_at, locale),
      }));
  },
  cloneForCopy: (source, base) => ({
    ...base,
    kind: 'copilot',
    config: {
      githubHost: source.config.githubHost,
      githubToken: '',
      user: { login: '', avatar_url: '', name: null, id: 0 },
    },
    state: null,
  }),
  prepareFormConfig: record => structuredClone(record.config),
  validateForm: (values, mode, ctx) => {
    if (mode === 'create' && !values.config.githubToken) {
      ctx.addIssue({ code: 'custom', message: 'upstreams.editor.validation.copilot', path: ['config'] });
    }
  },
  resolveMetricDisplays: resolveUpstreamMetricDisplays,
  metricLabelKeys: COPILOT_METRIC_LABEL_KEYS,
  ConfigSection: CopilotConfig,
});
