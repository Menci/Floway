import {
  accountStatus,
  actionableDisabledReason,
  findCredential,
  planLabel as claudeCodePlanLabel,
  quotaWindows,
  rateLimitedUntil,
  rawEntries,
  readProbeSnapshot,
  WINDOW_MINUTES,
  type AccountStatus,
  type ClaudeCodeAccountCredentialSummary,
  type ClaudeCodeQuotaSnapshotData,
  type ClaudeCodeRecord,
  type CredentialLookup,
  type ProbeSnapshot,
  type WindowKey,
  type WindowRow,
} from './account';
import { ClaudeCodeAccountCard } from './account-card';
import claudeIconUrl from './assets/claude-color.svg?no-inline';
import { ClaudeCodeConfig } from './config-section';
import { resolveUpstreamMetricDisplays } from '@floway-dev/upstream-claude-code-shared';
import {
  blockedSignal,
  defineUpstreamWebPlugin,
  meterDetail,
  shortAccountId,
  shownPercent,
  windowLengthLabel,
  type UpstreamSignal,
} from '@floway-dev/upstream-web';

export {
  accountStatus,
  actionableDisabledReason,
  ClaudeCodeAccountCard,
  ClaudeCodeConfig,
  claudeCodePlanLabel,
  findCredential,
  quotaWindows,
  rateLimitedUntil,
  rawEntries,
  readProbeSnapshot,
  WINDOW_MINUTES,
  type AccountStatus,
  type ClaudeCodeAccountCredentialSummary,
  type ClaudeCodeQuotaSnapshotData,
  type ClaudeCodeRecord,
  type CredentialLookup,
  type ProbeSnapshot,
  type WindowKey,
  type WindowRow,
};

const CLAUDE_CODE_METRIC_LABEL_KEYS = [
  'monitoring.upstreams.series.extraUsage',
  'monitoring.upstreams.series.namedRemaining',
  'monitoring.upstreams.series.namedUsage',
  'monitoring.upstreams.series.remaining',
  'monitoring.upstreams.series.usage',
] as const;

export const claudeCodeWebPlugin = defineUpstreamWebPlugin<ClaudeCodeRecord>()({
  kind: 'claude-code',
  defaultName: 'Claude Code',
  displayName: 'Claude Code',
  icon: { kind: 'svg', url: claudeIconUrl, maskSize: '80% 80%' },
  isOAuth: true,
  supportsUsageRefresh: true,
  formatSummary: (record, t) => {
    const account = record.config.accounts[0];
    if (!account) return t('upstreams.summary.noAccount');
    return account.email ?? shortAccountId(account.accountUuid);
  },
  formatPlanLabel: record => {
    const account = record.config.accounts[0];
    return account ? claudeCodePlanLabel(account) : null;
  },
  buildSignals: (record, { locale, now, quotaDisplay, t }) => {
    const lookup = findCredential(record);
    const credential = lookup.kind === 'present' ? lookup.credential : null;
    const windows: UpstreamSignal[] = quotaWindows(credential).map(row => {
      const length = windowLengthLabel(WINDOW_MINUTES[row.key], locale);
      // Anthropic reports the Sonnet allowance as a second window of the same
      // length, so the model it covers is what tells the two apart.
      const label = row.key === 'sevenDaySonnet' ? `${length} Sonnet` : length;
      return {
        key: row.key,
        percent: row.percent,
        value: shownPercent(t, row.percent, quotaDisplay),
        label,
        detail: meterDetail(t, label, row.percent, quotaDisplay, row.resetAt, row.fetchedAt, locale),
      };
    });

    const until = rateLimitedUntil(credential?.quotaSnapshot, now);
    return until === null ? windows : windows.concat(blockedSignal(until, t, locale, now));
  },
  usageRefreshRequirement: (_config, state) => ({
    disabled: !state.accounts.some(account => account.tokenKind === 'oauth'),
    hintKey: 'upstreams.editor.usageRefresh.claudeCodeRequirement',
  }),
  cloneForCopy: (_source, base) => ({
    ...base,
    kind: 'claude-code',
    config: { accounts: [] },
    state: { accounts: [] },
  }),
  prepareFormConfig: record => structuredClone(record.config),
  validateForm: (values, mode, ctx) => {
    if (mode === 'create' && values.config.accounts.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'upstreams.editor.validation.credential', path: ['config'] });
    }
  },
  resolveMetricDisplays: resolveUpstreamMetricDisplays,
  metricLabelKeys: CLAUDE_CODE_METRIC_LABEL_KEYS,
  ConfigSection: ClaudeCodeConfig,
});
