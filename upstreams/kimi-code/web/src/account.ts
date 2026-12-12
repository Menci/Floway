import type { KimiCodeDashboardUpstreamRecord } from '@floway-dev/upstream-kimi-code-control-plane';
import type { KimiCodeAccount, KimiCodeAccountUsage } from '@floway-dev/upstream-kimi-code-shared';
import { shortAccountId } from '@floway-dev/upstream-web';

export type KimiCodeRecord = KimiCodeDashboardUpstreamRecord;

export const kimiCodeAccount = (record: KimiCodeRecord): KimiCodeAccount | null =>
  record.state?.accountProbe?.observation?.data ?? null;

export const kimiCodeAccountName = (account: KimiCodeAccount): string =>
  account.nickname || shortAccountId(account.userId);

export const kimiCodePlanLabel = (record: KimiCodeRecord): string | null => {
  const account = kimiCodeAccount(record);
  return account === null || account.userLevelName === '' ? null : `Kimi ${account.userLevelName}`;
};

export const readKimiCodeWindows = (usage: KimiCodeAccountUsage) =>
  usage.windows.map(window => ({ ...window, percent: window.usedRatio * 100 }));
