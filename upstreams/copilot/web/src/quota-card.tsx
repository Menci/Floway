import { useState } from 'react';

import { copilotApi, copilotQuota, copilotQuotaName, type CopilotQuotaSnapshot, type CopilotRecord, formatBucketAmount, readBuckets, shownBuckets } from './quota';
import { useTranslation } from './translation';
import { QuotaProgressRow, useQuotaDisplay } from '@floway-dev/upstream-web';
import { UsageProbeSection } from '@floway-dev/upstream-web/vendor';
import { useLocale } from '@floway-dev/web-i18n';
import { callApi } from '@floway-dev/web-lib';
import { AdaptiveTime } from '@floway-dev/web-ui';
import { Text } from '@floway-dev/web-winui';

export function CopilotQuotaCard({ readOnly = false, record }: {
  readOnly?: boolean | undefined;
  record: CopilotRecord;
}) {
  const { t } = useTranslation();
  const quotaDisplay = useQuotaDisplay();
  const locale = useLocale();
  const [refreshed, setRefreshed] = useState<CopilotQuotaSnapshot | null>(null);
  const quota = refreshed ?? copilotQuota(record);
  const buckets = shownBuckets(readBuckets(quota));

  return (
    <UsageProbeSection
      emptyText={t('upstreamVendors.copilot.editor.quota.empty')}
      fetchProbe={signal => callApi(() => copilotApi.quota.$post(
        { json: { record: { id: record.id, kind: 'copilot', config: record.config, state: record.state ?? null } } },
        { init: { signal } },
      ))}
      hasData={quota !== null}
      loadLabel={t('upstreamVendors.copilot.editor.quota.load')}
      onRefreshed={data => setRefreshed(data ?? null)}
      readOnly={readOnly}
      refreshLabel={t('upstreamVendors.copilot.editor.quota.refresh')}
      title={t('upstreamVendors.copilot.editor.quota.title')}
    >
      {buckets.map(bucket => bucket.kind === 'metered'
        ? <QuotaProgressRow
            key={bucket.id}
            label={copilotQuotaName(t, bucket.id, 'allowance')}
            percent={bucket.usedPercent}
            quotaDisplay={quotaDisplay}
            right={<Text size={200} className="text-fui-fg3 tabular-nums">
              {t('upstreamVendors.copilot.editor.quota.amount', {
                amount: formatBucketAmount(bucket, quotaDisplay === 'used' ? bucket.used : bucket.remaining, locale),
                entitlement: formatBucketAmount(bucket, bucket.entitlement, locale),
              })}
            </Text>}
          />
        : <div className="grid gap-1" key={bucket.id}>
            <div className="flex items-baseline justify-between gap-3">
              <Text size={300}>{copilotQuotaName(t, bucket.id, 'allowance')}</Text>
              <Text size={200} className="text-fui-fg3">{t(`upstreamVendors.copilot.editor.quota.${bucket.kind}`)}</Text>
            </div>
          </div>)}
      {quota && (
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          {quota.reset_at != null && (
            <Text size={200} className="text-fui-fg3">
              <AdaptiveTime
                direction="any"
                format={({ text }) => t('upstreamVendors.copilot.editor.quota.resets', { date: text })}
                value={quota.reset_at}
              />
            </Text>
          )}
          <Text size={200} className="text-fui-fg3">
            <AdaptiveTime
              format={({ text }) => t('upstreamVendors.copilot.editor.quota.observed', { time: text })}
              value={quota.observed_at}
            />
          </Text>
        </div>
      )}
    </UsageProbeSection>
  );
}
