import { ArrowClockwiseRegular } from '@fluentui/react-icons';

import {
  accountStatus,
  actionableDisabledReason,
  type ClaudeCodeRecord,
  findCredential,
  planLabel,
  quotaWindows,
  rawEntries,
  readProbeSnapshot,
} from './account';
import { type TFunction, useTranslation } from './translation';
import { QuotaProgressRow, shortAccountId, UpstreamKindIcon, useQuotaDisplay, WALL_CLOCK_REFRESH_MS } from '@floway-dev/upstream-web';
import { useNow } from '@floway-dev/web-lib';
import { AdaptiveTime, StatusBadge, TruncationTooltip } from '@floway-dev/web-ui';
import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Button,
  MessageBar,
  MessageBarBody,
  Spinner,
  Text,
  Tooltip,
} from '@floway-dev/web-winui';

const windowStatusLabel = (status: string | null, t: TFunction): string | null => {
  if (status === null || status === 'allowed') return null;
  if (status === 'allowed_warning' || status === 'rejected') {
    return t(`upstreamVendors.claude-code.editor.windowStatus.${status}`);
  }
  return status;
};

export function ClaudeCodeAccountCard({ onRefreshQuota, probing, readOnly = false, record }: {
  onRefreshQuota: () => void;
  probing: boolean;
  readOnly?: boolean | undefined;
  record: ClaudeCodeRecord;
}) {
  const { t } = useTranslation();
  const quotaDisplay = useQuotaDisplay();
  const now = useNow(WALL_CLOCK_REFRESH_MS);
  const account = record.config.accounts[0];
  const lookup = findCredential(record);
  const credential = lookup.kind === 'present' ? lookup.credential : null;
  const quota = credential?.quotaSnapshot?.data ?? null;
  const probe = readProbeSnapshot(credential);
  const windows = quotaWindows(credential);
  const status = accountStatus(lookup, windows, now);
  const disabledReason = actionableDisabledReason(credential);

  const accountUuidShort = shortAccountId(account.accountUuid);
  const plan = planLabel(account);
  const headerRawEntries = rawEntries(quota?.raw);
  const probeExtraEntries = rawEntries(probe?.extras);
  const accessTokenExpiresAt = credential?.accessToken?.expiresAt ?? null;
  const statusLabel = status === null
    ? null
    : status.reason === 'heavy'
      ? t('upstreamVendors.claude-code.editor.status.heavy', { percent: status.percent })
      : t(`upstreamVendors.claude-code.editor.status.${status.reason}`);

  return <section className="grid gap-4">
    <div className="flex items-start gap-3">
      <UpstreamKindIcon kind="claude-code" className="h-8 w-8 shrink-0" />
      <div className="grid gap-1 min-w-0 flex-1">
        <Text block weight="semibold" truncate wrap={false}>{account.email ?? accountUuidShort}</Text>
        <div className="flex flex-wrap items-center gap-2">
          {credential?.tokenKind === 'setup-token' && <Tooltip content={t('upstreamVendors.claude-code.editor.setupTokenHint')} relationship="description">
            <span className="winui-focus-rect inline-flex" tabIndex={0}>
              <StatusBadge tone="neutral">{t('upstreamVendors.claude-code.editor.setupToken')}</StatusBadge>
            </span>
          </Tooltip>}
          {plan && <StatusBadge tone="accent">{plan}</StatusBadge>}
          <TruncationTooltip content={account.accountUuid} relationship="description">
            {measureRef => <Text size={200} className="winui-focus-rect text-fui-fg3 font-mono" ref={measureRef} tabIndex={0}>{accountUuidShort}</Text>}
          </TruncationTooltip>
          {account.email === null && <Tooltip content={t('upstreamVendors.claude-code.editor.noEmailScopeHint')} relationship="description">
            <Text size={200} className="winui-focus-rect text-fui-fg3" tabIndex={0}>{t('upstreamVendors.claude-code.editor.noEmailScope')}</Text>
          </Tooltip>}
        </div>
      </div>
      {status !== null && <StatusBadge tone={status.tone}>{statusLabel}</StatusBadge>}
    </div>

    {status?.tone === 'danger' && status.detail && <Text size={200} className="text-fui-fg2">{status.detail}</Text>}

    {lookup.kind === 'uuid-mismatch' && <MessageBar intent="error"><MessageBarBody>
      {t('upstreamVendors.claude-code.editor.uuidMismatch', { accountUuid: lookup.expectedAccountUuid })}
    </MessageBarBody></MessageBar>}

    <div className="flex flex-wrap items-center justify-between gap-2">
      <Text size={200} className="text-fui-fg2">
        {windows.length ? t('upstreamVendors.claude-code.editor.windows') : t('upstreamVendors.claude-code.editor.noSnapshot')}
      </Text>
      {!readOnly && <Button appearance="subtle" disabledFocusable={probing} icon={probing ? <Spinner size="tiny" /> : <ArrowClockwiseRegular />} onClick={onRefreshQuota} size="small">
        {t('upstreamVendors.claude-code.editor.refreshQuota')}
      </Button>}
    </div>

    {windows.length > 0 && <div className="grid gap-3">
      {windows.map(row => {
        const windowStatus = windowStatusLabel(row.status, t);
        return <QuotaProgressRow
          key={row.key}
          label={t(`upstreamVendors.claude-code.editor.window.${row.key}`)}
          percent={row.percent}
          quotaDisplay={quotaDisplay}
          right={windowStatus && <Text size={200} className="text-fui-fg3">{windowStatus}</Text>}
          footer={<div className="flex flex-wrap items-baseline justify-between gap-x-3">
            {row.resetAt && <Text size={200} className="text-fui-fg3">
              <AdaptiveTime
                direction="any"
                format={({ text }) => t('upstreamVendors.claude-code.editor.resetsAt', { time: text })}
                intervalMs={WALL_CLOCK_REFRESH_MS}
                value={row.resetAt}
              />
            </Text>}
            <Text size={200} className="text-fui-fg3">
              <AdaptiveTime
                format={({ text }) => t('upstreamVendors.claude-code.editor.observed', { time: text })}
                intervalMs={WALL_CLOCK_REFRESH_MS}
                value={row.fetchedAt}
              />
            </Text>
          </div>}
        />;
      })}
    </div>}

    <div className="flex flex-wrap items-center gap-2 empty:hidden">
      {quota?.overage?.status === 'allowed' && <Text size={200} className="text-fui-fg2">
        {t('upstreamVendors.claude-code.editor.overageAllowed')}
      </Text>}
      {disabledReason && <StatusBadge tone="danger">
        {t('upstreamVendors.claude-code.editor.disabledReason', { reason: disabledReason })}
      </StatusBadge>}
      {quota?.fallbackAvailable === false && <StatusBadge tone="warning">
        {t('upstreamVendors.claude-code.editor.fallbackUnavailable')}
      </StatusBadge>}
    </div>

    {(headerRawEntries.length > 0 || probeExtraEntries.length > 0) && <Accordion collapsible>
      {headerRawEntries.length > 0 && <AccordionItem value="rate-limit">
        <AccordionHeader>{t('upstreamVendors.claude-code.editor.rawRateLimit', { count: headerRawEntries.length })}</AccordionHeader>
        <AccordionPanel><EntryList entries={headerRawEntries} /></AccordionPanel>
      </AccordionItem>}
      {probeExtraEntries.length > 0 && <AccordionItem value="usage">
        <AccordionHeader>{t('upstreamVendors.claude-code.editor.rawUsage', { count: probeExtraEntries.length })}</AccordionHeader>
        <AccordionPanel><EntryList entries={probeExtraEntries} /></AccordionPanel>
      </AccordionItem>}
    </Accordion>}

    <div className="flex flex-wrap gap-x-4 gap-y-1 border-0 border-t border-solid border-fui-divider pt-3">
      {credential?.stateUpdatedAt && <Text size={200} className="text-fui-fg3">
        <AdaptiveTime
          format={({ text }) => t('upstreamVendors.claude-code.editor.stateUpdated', { time: text })}
          intervalMs={WALL_CLOCK_REFRESH_MS}
          value={credential.stateUpdatedAt}
        />
      </Text>}
      {accessTokenExpiresAt !== null && <Text size={200} className="text-fui-fg3">
        <AdaptiveTime
          direction="any"
          format={({ text }) => t('upstreamVendors.claude-code.editor.tokenExpires', { time: text })}
          intervalMs={WALL_CLOCK_REFRESH_MS}
          value={accessTokenExpiresAt}
        />
      </Text>}
    </div>
  </section>;
}

function EntryList({ entries }: { entries: [string, string][] }) {
  return <dl className="grid gap-1 m-0 text-fui-base200 leading-[var(--lineHeightBase200)]">
    {entries.map(([key, value]) => <div key={key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-3">
      <TruncationTooltip content={key} relationship="label">
        {measureRef => <dt className="winui-focus-rect truncate font-mono text-fui-fg3" ref={measureRef} tabIndex={0}>{key}</dt>}
      </TruncationTooltip>
      <TruncationTooltip content={value} relationship="label">
        {measureRef => <dd className="winui-focus-rect truncate font-mono text-fui-fg2 m-0" ref={measureRef} tabIndex={0}>{value}</dd>}
      </TruncationTooltip>
    </div>)}
  </dl>;
}
