import { useState } from 'react';

import { accountStatus, type ChatGPTRecord, chatgptRenewable, findCredential, latestCredits, planLabel, quotaEntries } from './account';
import { ChatGPTResetCards } from './reset-cards';
import { useTranslation } from './translation';
import { QuotaProgressRow, shortAccountId, UpstreamKindIcon, useQuotaDisplay, WALL_CLOCK_REFRESH_MS } from '@floway-dev/upstream-web';
import { useLocale } from '@floway-dev/web-i18n';
import { dateTime, useNow } from '@floway-dev/web-lib';
import { StatusBadge, TruncationTooltip } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

export function ChatGPTAccountCard({ readOnly = false, record }: {
  readOnly?: boolean | undefined;
  record: ChatGPTRecord;
}) {
  const { t } = useTranslation();
  const quotaDisplay = useQuotaDisplay();
  const now = useNow(WALL_CLOCK_REFRESH_MS);
  const locale = useLocale();
  const account = record.config.accounts[0];
  const lookup = findCredential(record);
  const credential = lookup.kind === 'present' ? lookup.credential : null;
  const [reset, setReset] = useState<{ accountId: string | null; at: number } | null>(null);
  const visibleQuota = reset?.accountId === account.chatgptAccountId
    ? Object.fromEntries(Object.entries(record.chatgpt_quota ?? {}).filter(([, snapshot]) => Date.parse(snapshot.observed_at) > reset.at))
    : record.chatgpt_quota;
  const entries = quotaEntries(visibleQuota, now);
  const credits = latestCredits(visibleQuota);
  const status = accountStatus(lookup, entries);

  const statusLabel = status === null
    ? null
    : status.reason === 'heavy'
      ? t('upstreamVendors.chatgpt.editor.status.heavy', { percent: status.percent })
      : status.reason === 'rate-limited'
        ? t('upstreamVendors.chatgpt.editor.status.rateLimited', { time: dateTime(status.until, locale) })
        : t(`upstreamVendors.chatgpt.editor.status.${status.reason}`);

  const renewable = credential === null ? null : chatgptRenewable(credential);
  const accountId = account.chatgptAccountId;
  const expiresAt = credential?.accessToken?.expiresAt ?? null;
  const bearerLabel = expiresAt !== null
    ? t('upstreamVendors.chatgpt.editor.expires', { time: dateTime(new Date(expiresAt).toISOString(), locale) })
    : renewable === false
      ? t('upstreamVendors.chatgpt.editor.expiryUnknownAccessOnly')
      : t('upstreamVendors.chatgpt.editor.expiryUnknown');

  return <section className="grid gap-4">
    <div className="flex items-start gap-3">
      <UpstreamKindIcon kind="chatgpt" className="h-8 w-8 shrink-0" />
      <div className="grid gap-1 min-w-0 flex-1">
        <Text block weight="semibold" truncate wrap={false}>{account.email ?? t('upstreamVendors.chatgpt.editor.unknownEmail')}</Text>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone="accent">{planLabel(account) ?? t('upstreamVendors.chatgpt.editor.unknownPlan')}</StatusBadge>
          {renewable === false && <StatusBadge tone="warning">
            {t('upstreamVendors.chatgpt.editor.accessOnly')}
          </StatusBadge>}
          {credits?.credits_has_credits !== false && credits?.credits_balance !== undefined && Number.isFinite(credits.credits_balance) && credits.credits_balance > 0 && (
            <Text size={200} className="text-fui-fg2 tabular-nums">
              {t('upstreamVendors.chatgpt.editor.credits', { balance: credits.credits_balance })}
            </Text>
          )}
          {accountId === null
            ? <Text size={200} className="text-fui-fg3">{t('upstreamVendors.chatgpt.editor.unknownAccountId')}</Text>
            : <TruncationTooltip content={accountId} relationship="description">
                {measureRef => <Text size={200} className="winui-focus-rect text-fui-fg3 font-mono mono-size-xs" ref={measureRef} tabIndex={0}>{shortAccountId(accountId)}</Text>}
              </TruncationTooltip>}
        </div>
      </div>
      {status !== null && <StatusBadge tone={status.tone}>{statusLabel}</StatusBadge>}
    </div>

    {status?.tone === 'danger' && status.detail && <Text size={200} className="text-fui-fg2">{status.detail}</Text>}

    {credential && <Text size={200} className="text-fui-fg3">{bearerLabel}</Text>}

    {entries.length === 0
      ? <Text size={200} className="text-fui-fg3">{t('upstreamVendors.chatgpt.editor.noSnapshot')}</Text>
      : entries.map(entry => <section className="grid gap-3 border-0 border-t border-solid border-fui-divider py-3 first:border-t-0" key={entry.key}>
          <div className="min-w-0">
            <TruncationTooltip content={entry.label} relationship="label">
              {measureRef => <Text block className="winui-focus-rect" ref={measureRef} truncate weight="semibold" tabIndex={0} wrap={false}>{entry.label}</Text>}
            </TruncationTooltip>
          </div>
          {entry.windows.map(item => (
            <QuotaProgressRow
              key={item.key}
              label={t(`upstreamVendors.chatgpt.editor.window.${item.key}`)}
              percent={item.percent}
              quotaDisplay={quotaDisplay}
              right={item.windowMinutes !== null && <Text size={200} className="text-fui-fg3">
                {t('upstreamVendors.chatgpt.editor.windowMinutes', { minutes: item.windowMinutes })}
              </Text>}
              footer={item.resetAt && <Text size={200} className="text-fui-fg3">
                {t('upstreamVendors.chatgpt.editor.resetsAt', { time: dateTime(item.resetAt, locale) })}
              </Text>}
            />
          ))}
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {entry.rateLimitedUntil && <Text size={200} className="text-fui-fg3">
              {t('upstreamVendors.chatgpt.editor.rateLimitedUntil', { time: dateTime(entry.rateLimitedUntil, locale) })}
            </Text>}
            <Text size={200} className="text-fui-fg3">{t('upstreamVendors.chatgpt.editor.observed', { time: dateTime(entry.observedAt, locale) })}</Text>
          </div>
        </section>)}

    {credential?.state_updated_at && <Text size={200} className="text-fui-fg3 border-0 border-t border-solid border-fui-divider pt-3">
      {t('upstreamVendors.chatgpt.editor.stateUpdated', { time: dateTime(credential.state_updated_at, locale) })}
    </Text>}

    {!readOnly && record.id !== '' && <ChatGPTResetCards
      key={`${record.id}:${account.chatgptAccountId}`}
      record={record}
      onQuotaReset={() => setReset({ accountId: account.chatgptAccountId, at: Date.now() })}
    />}
  </section>;
}
