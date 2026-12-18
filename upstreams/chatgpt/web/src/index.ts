import {
  latestCredits,
  latestQuotaEntry,
  planLabel as chatgptPlanLabel,
  quotaEntries,
  type ChatGPTRecord,
} from './account';
import openaiIconUrl from './assets/openai.svg?no-inline';
import { ChatGPTConfig } from './config-section';
import { resolveUpstreamMetricDisplays } from '@floway-dev/upstream-chatgpt-shared';
import {
  blockedSignal,
  defineUpstreamWebRegistration,
  meterDetail,
  shortAccountId,
  shownPercent,
  windowLengthLabel,
  type UpstreamSignal,
} from '@floway-dev/upstream-web';

const CHATGPT_METRIC_LABEL_KEYS = [
  'monitoring.upstreams.series.credits',
  'monitoring.upstreams.series.namedRemaining',
  'monitoring.upstreams.series.namedUsage',
  'monitoring.upstreams.series.remaining',
  'monitoring.upstreams.series.usage',
] as const;

export const chatgptWebRegistration = defineUpstreamWebRegistration<ChatGPTRecord>()({
  kind: 'chatgpt',
  catalogMode: 'remote',
  defaultName: 'ChatGPT',
  displayName: 'ChatGPT',
  icon: { kind: 'svg', url: openaiIconUrl, maskSize: '80% 80%' },
  isOAuth: true,
  supportsUsageRefresh: true,
  supportsExternalWebSearch: true,
  formatSummary: (record, t) => {
    const account = record.config.accounts[0];
    if (!account) return t('upstreamWeb.summary.noAccount');
    const identity = account.email
      ?? (account.chatgptAccountId === null ? null : shortAccountId(account.chatgptAccountId));
    return identity ?? chatgptPlanLabel(account) ?? t('upstreamWeb.summary.noAccount');
  },
  formatPlanLabel: record => {
    const account = record.config.accounts[0];
    return account ? chatgptPlanLabel(account) : null;
  },
  buildSignals: (record, { locale, now, quotaDisplay, t }) => {
    const entry = latestQuotaEntry(quotaEntries(record.chatgpt_quota, now));
    const credits = latestCredits(record.chatgpt_quota);
    const signals: UpstreamSignal[] = entry === null ? [] : entry.windows.map(item => {
      // Codex states each window's length in minutes and nothing else names it,
      // so an unlabelled window falls back to the position it arrived in.
      const label = item.windowMinutes === null
        ? t(`upstreamVendors.chatgpt.signals.window.${item.key}`)
        : windowLengthLabel(item.windowMinutes, locale);
      return {
        key: item.key,
        percent: item.percent,
        value: shownPercent(t, item.percent, quotaDisplay),
        label,
        detail: meterDetail(t, label, item.percent, quotaDisplay, item.resetAt, entry.observedAt, locale),
      };
    });

    // A balance of nothing says nothing here, whether the account reports it as a
    // zero or as having no credits at all -- and Codex's own status line drops any
    // balance at or below zero. The editor card keeps both, as it keeps a charge
    // of nothing.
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
    // The windows beside it can read low while it holds: a 429 names the limit
    // family that tripped, which is not always one of the two this row shows.
    // `quotaEntries` has already dropped a limit that has lifted.
    if (entry?.rateLimitedUntil == null) return signals;
    return signals.concat(blockedSignal(entry.rateLimitedUntil, t, locale, now));
  },
  cloneForCopy: (_source, base) => ({
    ...base,
    kind: 'chatgpt',
    config: { accounts: [] },
    state: { accounts: [] },
  }),
  prepareFormConfig: record => structuredClone(record.config),
  validateForm: (values, mode, ctx) => {
    if (mode === 'create' && values.config.accounts.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'upstreamWeb.editor.validation.credential', path: ['config'] });
    }
  },
  resolveMetricDisplays: resolveUpstreamMetricDisplays,
  metricLabelKeys: CHATGPT_METRIC_LABEL_KEYS,
  ConfigSection: ChatGPTConfig,
});
