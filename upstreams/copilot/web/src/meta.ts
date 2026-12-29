import githubCopilotIconUrl from './assets/githubcopilot.svg?no-inline';
import { copilotQuota, copilotQuotaName, readBuckets, type CopilotRecord } from './quota';
import { planLabel as copilotPlanLabel } from './seat';
import { resolveUpstreamMetricDisplays } from '@floway-dev/upstream-copilot-shared';
import {
  meterDetail,
  shownPercent,
  type UpstreamWebRegistration,
} from '@floway-dev/upstream-web';
import { adaptiveTimeParts } from '@floway-dev/web-lib';

const COPILOT_METRIC_LABEL_KEYS = [
  'upstreamVendors.copilot.monitoringSeries.chat.allowance',
  'upstreamVendors.copilot.monitoringSeries.chat.remaining',
  'upstreamVendors.copilot.monitoringSeries.chat.usage',
  'upstreamVendors.copilot.monitoringSeries.completions.allowance',
  'upstreamVendors.copilot.monitoringSeries.completions.remaining',
  'upstreamVendors.copilot.monitoringSeries.completions.usage',
  'upstreamVendors.copilot.monitoringSeries.other.allowance',
  'upstreamVendors.copilot.monitoringSeries.other.remaining',
  'upstreamVendors.copilot.monitoringSeries.other.usage',
  'upstreamVendors.copilot.monitoringSeries.premiumInteractions.allowance',
  'upstreamVendors.copilot.monitoringSeries.premiumInteractions.remaining',
  'upstreamVendors.copilot.monitoringSeries.premiumInteractions.usage',
] as const;

export const copilotWebMeta = {
  kind: 'copilot',
  catalogMode: 'remote',
  defaultName: 'GitHub Copilot',
  displayName: 'Copilot',
  icon: { kind: 'svg', url: githubCopilotIconUrl, maskSize: '100% 100%' },
  isOAuth: true,
  supportsUsageRefresh: true,
  formatSummary: (record, t) => record.config.user.login
    ? `${record.config.githubHost}/${record.config.user.login}`
    : t('upstreamVendors.copilot.summary'),
  formatPlanLabel: copilotPlanLabel,
  buildSignals: (record, { locale, now, quotaDisplay, t }) => {
    const quota = copilotQuota(record);
    if (quota === null) return [];
    const resetLabel = quota.reset_at == null ? null : (() => {
      const parts = adaptiveTimeParts(quota.reset_at, locale, { now, direction: 'any' });
      return parts.isRelative ? parts.text : t('upstreamWeb.signals.until', { date: parts.text });
    })();
    // Only what is capped: the editor card stands a row in for a seat with nothing
    // metered, but a row of readings has nothing to read there. A seat's buckets
    // all reset together, so the reset timing says more here than the bucket's own name
    // would; the name stays in the tooltip. The id is an open string GitHub owns
    // and is never rewritten into a table of ours.
    return readBuckets(quota)
      .filter(bucket => bucket.kind === 'metered')
      .map(bucket => ({
        key: bucket.id,
        percent: bucket.usedPercent,
        value: shownPercent(t, bucket.usedPercent, quotaDisplay),
        label: resetLabel,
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
      ctx.addIssue({ code: 'custom', message: 'upstreamVendors.copilot.validation', path: ['config'] });
    }
  },
  resolveMetricDisplays: resolveUpstreamMetricDisplays,
  metricLabelKeys: COPILOT_METRIC_LABEL_KEYS,
} as const satisfies Omit<
  UpstreamWebRegistration<'copilot', CopilotRecord>,
  'ConfigSection' | 'ApiPathsSection'
>;
