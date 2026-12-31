import githubCopilotIconUrl from './assets/githubcopilot.svg?no-inline';
import { copilotQuota, copilotQuotaName, readBuckets, type CopilotRecord } from './quota';
import { planLabel as copilotPlanLabel } from './seat';
import { resolveUpstreamMetricDisplays } from '@floway-dev/upstream-copilot-shared';
import {
  type UpstreamWebRegistration,
} from '@floway-dev/upstream-web';
import { meterSignal, resetUntilLabel } from '@floway-dev/upstream-web/vendor';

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
  buildSignals: (record, ctx) => {
    const quota = copilotQuota(record);
    if (quota === null) return [];
    const resetLabel = quota.reset_at == null ? null : resetUntilLabel(quota.reset_at, ctx);
    return readBuckets(quota)
      .filter(bucket => bucket.kind === 'metered')
      .map(bucket => meterSignal(ctx, {
        key: bucket.id,
        percent: bucket.usedPercent,
        label: resetLabel,
        detailLabel: copilotQuotaName(ctx.t, bucket.id, 'allowance'),
        resetAt: quota.reset_at ?? null,
        observedAt: quota.observed_at,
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
