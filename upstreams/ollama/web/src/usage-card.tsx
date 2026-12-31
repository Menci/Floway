import type { InferResponseType } from 'hono/client';
import { useState } from 'react';

import { useTranslation } from './translation';
import { activityCostHint, activityCostText, activityRangeDays, type OllamaRecord, readWindows } from './usage';
import type { OllamaControlPlaneRoutes } from '@floway-dev/upstream-ollama-control-plane';
import { readOllamaAccountUsage } from '@floway-dev/upstream-ollama-shared';
import { createUpstreamApiClient, QuotaProgressRow, UpstreamKindIcon, useQuotaDisplay } from '@floway-dev/upstream-web';
import { UsageProbeSection } from '@floway-dev/upstream-web/vendor';
import { useLocale } from '@floway-dev/web-i18n';
import { callApi } from '@floway-dev/web-lib';
import { AdaptiveTime, OutcomeMessageBar, StatusBadge } from '@floway-dev/web-ui';
import { InfoLabel, Text } from '@floway-dev/web-winui';

const ollamaApi = createUpstreamApiClient<OllamaControlPlaneRoutes>('ollama');
type OllamaUsageRefresh = InferResponseType<typeof ollamaApi.usage.$post, 200>;

export function OllamaUsageCard({ probeRecord, readOnly = false, record }: {
  probeRecord: Record<string, unknown>;
  readOnly?: boolean | undefined;
  record: OllamaRecord;
}) {
  const { t } = useTranslation();
  const quotaDisplay = useQuotaDisplay();
  const locale = useLocale();
  const [refreshed, setRefreshed] = useState<OllamaUsageRefresh | null>(null);

  const stored = record.state?.usageProbe ?? null;
  const observation = refreshed?.observation ?? stored?.observation ?? null;
  const account = refreshed?.account ?? record.state?.account ?? null;
  const usage = observation === null ? null : readOllamaAccountUsage(observation.data);
  const windows = usage === null ? [] : readWindows(usage.included);
  const backgroundError = refreshed === null ? stored?.error ?? null : null;
  const accountName = account?.name ?? account?.email ?? null;

  return (
    <UsageProbeSection
      emptyText={t('upstreamVendors.ollama.editor.usage.empty')}
      fetchProbe={signal => callApi(() => ollamaApi.usage.$post({ json: { record: probeRecord as never } }, { init: { signal } }))}
      hasData={observation !== null}
      header={accountName !== null && (
        <div className="flex items-center gap-3 min-w-0">
          <UpstreamKindIcon kind="ollama" className="h-8 w-8 shrink-0" />
          <div className="grid gap-0.5 min-w-0 flex-1">
            <Text block weight="semibold" truncate wrap={false}>{accountName}</Text>
            {account?.email && account.name && (
              <Text block size={200} className="text-fui-fg2" truncate wrap={false}>{account.email}</Text>
            )}
          </div>
          {account?.plan && <StatusBadge tone="accent" className="capitalize">{account.plan}</StatusBadge>}
        </div>
      )}
      loadLabel={t('upstreamVendors.ollama.editor.usage.load')}
      onRefreshed={setRefreshed}
      readOnly={readOnly}
      refreshLabel={t('upstreamVendors.ollama.editor.usage.refresh')}
      title={t('upstreamVendors.ollama.editor.usage.title')}
      warnings={backgroundError !== null && (
        <OutcomeMessageBar intent="warning">
          {t('upstreamVendors.ollama.editor.usage.backgroundFailed', { message: backgroundError })}
        </OutcomeMessageBar>
      )}
    >
      {usage?.included.kind === 'credits' && (
        <div className="grid gap-1">
          <div className="flex items-baseline justify-between gap-3">
            <InfoLabel info={t('upstreamVendors.ollama.editor.usage.balanceHint.included')}>
              {t('upstreamVendors.ollama.editor.usage.balance.included')}
            </InfoLabel>
            <Text className="tabular-nums">{activityCostText(usage.included.balanceUsd)}</Text>
          </div>
          <div className="flex flex-wrap justify-between gap-x-3">
            <Text size={200} className="text-fui-fg3 tabular-nums">
              {t('upstreamVendors.ollama.editor.usage.allowance', { amount: activityCostText(usage.included.allowanceUsd) })}
            </Text>
            <Text size={200} className="text-fui-fg3">
              <AdaptiveTime
                direction="any"
                format={({ text }) => t('upstreamVendors.ollama.editor.usage.resets', { time: text })}
                value={usage.included.until}
              />
            </Text>
          </div>
        </div>
      )}
      {windows.map(usageWindow => (
        <QuotaProgressRow
          key={usageWindow.key}
          label={t(`upstreamVendors.ollama.editor.usage.window.${usageWindow.key}`)}
          percent={usageWindow.percent}
          quotaDisplay={quotaDisplay}
          footer={
            <Text size={200} className="text-fui-fg3 tabular-nums">
              <AdaptiveTime
                direction="any"
                format={({ text }) => t('upstreamVendors.ollama.editor.usage.resets', { time: text })}
                value={usageWindow.resetsAt}
              />
            </Text>
          }
        />
      ))}
      {usage !== null && (
        <div className="flex justify-between gap-3">
          <InfoLabel info={t('upstreamVendors.ollama.editor.usage.balanceHint.purchased')}>
            {t('upstreamVendors.ollama.editor.usage.balance.purchased')}
          </InfoLabel>
          <Text className="tabular-nums">{activityCostText(usage.purchasedBalanceUsd)}</Text>
        </div>
      )}
      {usage?.activity.usageUsd != null && (
        <div className="flex justify-between gap-3">
          <InfoLabel info={activityCostHint(usage.activity, t, locale)}>
            {t('upstreamVendors.ollama.editor.usage.recentUsage', { count: activityRangeDays(usage.activity.range) })}
          </InfoLabel>
          <Text className="tabular-nums">{activityCostText(usage.activity.usageUsd)}</Text>
        </div>
      )}
      {observation !== null && (
        <Text size={200} align="end" className="text-fui-fg3">
          <AdaptiveTime
            format={({ text }) => t('upstreamVendors.ollama.editor.usage.observed', { time: text })}
            value={observation.fetchedAt}
          />
        </Text>
      )}
    </UsageProbeSection>
  );
}
