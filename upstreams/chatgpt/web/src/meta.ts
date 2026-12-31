import {
  latestCredits,
  latestQuotaEntry,
  planLabel,
  quotaEntries,
  type ChatGPTRecord,
} from './account';
import openaiIconUrl from './assets/openai.svg?no-inline';
import { resolveUpstreamMetricDisplays } from '@floway-dev/upstream-chatgpt-shared';
import {
  blockedSignal,
  shortAccountId,
  windowLengthLabel,
  type UpstreamSignal,
  type UpstreamWebRegistration,
} from '@floway-dev/upstream-web';
import { meterSignal, oauthAccountsMeta } from '@floway-dev/upstream-web/vendor';

const CHATGPT_METRIC_LABEL_KEYS = [
  'monitoring.upstreams.series.credits',
  'monitoring.upstreams.series.namedRemaining',
  'monitoring.upstreams.series.namedUsage',
  'monitoring.upstreams.series.remaining',
  'monitoring.upstreams.series.usage',
] as const;

export const chatgptWebMeta = {
  kind: 'chatgpt',
  catalogMode: 'remote',
  defaultName: 'ChatGPT',
  displayName: 'ChatGPT',
  icon: { kind: 'svg', url: openaiIconUrl, maskSize: '80% 80%' },
  ...oauthAccountsMeta<'chatgpt', ChatGPTRecord>('chatgpt'),
  supportsExternalWebSearch: true,
  formatSummary: (record, t) => {
    const account = record.config.accounts[0];
    if (!account) return t('upstreamWeb.summary.noAccount');
    const identity = account.email
      ?? (account.chatgptAccountId === null ? null : shortAccountId(account.chatgptAccountId));
    return identity ?? planLabel(account) ?? t('upstreamWeb.summary.noAccount');
  },
  formatPlanLabel: record => {
    const account = record.config.accounts[0];
    return account ? planLabel(account) : null;
  },
  buildSignals: (record, ctx) => {
    const { locale, now, t } = ctx;
    const entry = latestQuotaEntry(quotaEntries(record.chatgpt_quota, now));
    const credits = latestCredits(record.chatgpt_quota);
    const signals: UpstreamSignal[] = entry === null ? [] : entry.windows.map(item => meterSignal(ctx, {
      key: item.key,
      percent: item.percent,
      label: item.windowMinutes === null
        ? t(`upstreamVendors.chatgpt.signals.window.${item.key}`)
        : windowLengthLabel(item.windowMinutes, locale),
      resetAt: item.resetAt,
      observedAt: entry.observedAt,
    }));

    const balance = credits?.credits_has_credits === false ? 0 : credits?.credits_balance;
    if (balance !== undefined && Number.isFinite(balance) && balance > 0) {
      signals.push({
        key: 'credits',
        percent: null,
        value: t('upstreamVendors.chatgpt.signals.credits', { balance }),
        label: null,
        detail: t('upstreamVendors.chatgpt.signals.creditsDetail'),
      });
    }
    if (entry?.rateLimitedUntil == null) return signals;
    return signals.concat(blockedSignal(entry.rateLimitedUntil, t, locale, now));
  },
  resolveMetricDisplays: resolveUpstreamMetricDisplays,
  metricLabelKeys: CHATGPT_METRIC_LABEL_KEYS,
} as const satisfies Omit<
  UpstreamWebRegistration<'chatgpt', ChatGPTRecord>,
  'ConfigSection' | 'ApiPathsSection'
>;
