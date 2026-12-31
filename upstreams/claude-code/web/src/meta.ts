import {
  findCredential,
  planLabel,
  quotaWindows,
  rateLimitedUntil,
  WINDOW_MINUTES,
  type ClaudeCodeRecord,
} from './account';
import claudeIconUrl from './assets/claude-color.svg?no-inline';
import { resolveUpstreamMetricDisplays } from '@floway-dev/upstream-claude-code-shared';
import {
  blockedSignal,
  shortAccountId,
  windowLengthLabel,
  type UpstreamSignal,
  type UpstreamWebRegistration,
} from '@floway-dev/upstream-web';
import { meterSignal, oauthAccountsMeta } from '@floway-dev/upstream-web/vendor';

const CLAUDE_CODE_METRIC_LABEL_KEYS = [
  'monitoring.upstreams.series.extraUsage',
  'monitoring.upstreams.series.namedRemaining',
  'monitoring.upstreams.series.namedUsage',
  'monitoring.upstreams.series.remaining',
  'monitoring.upstreams.series.usage',
] as const;

export const claudeCodeWebMeta = {
  kind: 'claude-code',
  catalogMode: 'remote',
  defaultName: 'Claude Code',
  displayName: 'Claude Code',
  icon: { kind: 'svg', url: claudeIconUrl, maskSize: '80% 80%' },
  ...oauthAccountsMeta<'claude-code', ClaudeCodeRecord>('claude-code'),
  formatSummary: (record, t) => {
    const account = record.config.accounts[0];
    if (!account) return t('upstreamWeb.summary.noAccount');
    return account.email ?? shortAccountId(account.accountUuid);
  },
  formatPlanLabel: record => {
    const account = record.config.accounts[0];
    return account ? planLabel(account) : null;
  },
  buildSignals: (record, ctx) => {
    const lookup = findCredential(record);
    const credential = lookup.kind === 'present' ? lookup.credential : null;
    const windows: UpstreamSignal[] = quotaWindows(credential).map(row => {
      const length = windowLengthLabel(WINDOW_MINUTES[row.key], ctx.locale);
      const label = row.key === 'sevenDaySonnet' ? `${length} Sonnet` : length;
      return meterSignal(ctx, { key: row.key, percent: row.percent, label, resetAt: row.resetAt, observedAt: row.fetchedAt });
    });

    const until = rateLimitedUntil(credential?.quotaSnapshot, ctx.now);
    return until === null ? windows : windows.concat(blockedSignal(until, ctx.t, ctx.locale, ctx.now));
  },
  usageRefreshRequirement: (_config, state) => ({
    disabled: !state.accounts.some(account => account.tokenKind === 'oauth'),
    hintKey: 'upstreamVendors.claude-code.usageRefreshRequirement',
  }),
  resolveMetricDisplays: resolveUpstreamMetricDisplays,
  metricLabelKeys: CLAUDE_CODE_METRIC_LABEL_KEYS,
} as const satisfies Omit<
  UpstreamWebRegistration<'claude-code', ClaudeCodeRecord>,
  'ConfigSection' | 'ApiPathsSection'
>;
