import type { InferResponseType } from 'hono/client';
import { useState } from 'react';

import { kimiCodeAccount, kimiCodeAccountName, readKimiCodeWindows, type KimiCodeRecord } from './account';
import { useTranslation } from './translation';
import type { KimiCodeControlPlaneRoutes } from '@floway-dev/upstream-kimi-code-control-plane';
import { readKimiCodeUsage } from '@floway-dev/upstream-kimi-code-shared';
import { createUpstreamApiClient, QuotaProgressRow, UpstreamKindIcon, useQuotaDisplay } from '@floway-dev/upstream-web';
import { UsageProbeSection } from '@floway-dev/upstream-web/vendor';
import { callApi } from '@floway-dev/web-lib';
import { AdaptiveTime, OutcomeMessageBar, StatusBadge } from '@floway-dev/web-ui';
import { Text } from '@floway-dev/web-winui';

const kimiCodeApi = createUpstreamApiClient<KimiCodeControlPlaneRoutes>('kimi-code');
type KimiCodeUsageRefresh = InferResponseType<typeof kimiCodeApi.usage.$post, 200>;

export function KimiCodeUsageCard({ probeRecord, readOnly = false, record }: {
  probeRecord: Record<string, unknown>;
  readOnly?: boolean | undefined;
  record: KimiCodeRecord;
}) {
  const { t } = useTranslation();
  const quotaDisplay = useQuotaDisplay();
  const [refreshed, setRefreshed] = useState<KimiCodeUsageRefresh | null>(null);
  const stored = record.state?.usageProbe ?? null;
  const observation = refreshed?.observation ?? stored?.observation ?? null;
  const account = refreshed?.account?.data ?? kimiCodeAccount(record);
  const usage = observation === null ? null : readKimiCodeUsage(observation.data);
  const windows = usage === null ? [] : readKimiCodeWindows(usage);
  const backgroundError = refreshed === null ? stored?.error ?? null : null;

  return (
    <UsageProbeSection
      emptyText={t('upstreamVendors.kimi-code.editor.usage.empty')}
      fetchProbe={signal => callApi(() => kimiCodeApi.usage.$post({ json: { record: probeRecord as never } }, { init: { signal } }))}
      hasData={observation !== null}
      header={account !== null && (
        <div className="flex items-center gap-3 min-w-0">
          <UpstreamKindIcon kind="kimi-code" className="h-8 w-8 shrink-0" />
          <Text block className="min-w-0 flex-1" weight="semibold" truncate wrap={false}>{kimiCodeAccountName(account)}</Text>
          {account.userLevelName && <StatusBadge tone="accent">{account.userLevelName}</StatusBadge>}
        </div>
      )}
      loadLabel={t('upstreamVendors.kimi-code.editor.usage.load')}
      onRefreshed={setRefreshed}
      readOnly={readOnly}
      refreshLabel={t('upstreamVendors.kimi-code.editor.usage.refresh')}
      title={t('upstreamVendors.kimi-code.editor.usage.title')}
      warnings={
        <>
          {backgroundError !== null && (
            <OutcomeMessageBar intent="warning">
              {t('upstreamVendors.kimi-code.editor.usage.backgroundFailed', { message: backgroundError })}
            </OutcomeMessageBar>
          )}
          {refreshed?.accountError && (
            <OutcomeMessageBar intent="warning">
              {t('upstreamVendors.kimi-code.editor.usage.accountFailed', { message: refreshed.accountError })}
            </OutcomeMessageBar>
          )}
        </>
      }
    >
      {windows.map(window => (
        <QuotaProgressRow
          key={window.id}
          label={t(`upstreamVendors.kimi-code.editor.usage.window.${window.id}`)}
          percent={window.percent}
          quotaDisplay={quotaDisplay}
          footer={
            <Text size={200} className="text-fui-fg3 tabular-nums">
              <AdaptiveTime
                direction="any"
                format={({ text }) => t('upstreamVendors.kimi-code.editor.usage.resets', { time: text })}
                value={window.resetsAt}
              />
            </Text>
          }
        />
      ))}
      {usage?.monthlyCodeUsedRatio != null && (
        <Text size={200} className="text-fui-fg2">
          {t('upstreamVendors.kimi-code.editor.usage.monthlyCodeShare', { percent: Math.round(usage.monthlyCodeUsedRatio * 1000) / 10 })}
        </Text>
      )}
      {observation !== null && (
        <Text size={200} align="end" className="text-fui-fg3">
          <AdaptiveTime
            format={({ text }) => t('upstreamVendors.kimi-code.editor.usage.updated', { time: text })}
            value={observation.fetchedAt}
          />
        </Text>
      )}
    </UsageProbeSection>
  );
}
