import { useCallback, useState } from 'react';

import { copilotApi, copilotQuota, copilotQuotaName, type CopilotQuotaSnapshot, type CopilotRecord, formatBucketAmount, readBuckets, shownBuckets } from './quota';
import { useTranslation } from './translation';
import { QuotaProgressRow, useQuotaDisplay } from '@floway-dev/upstream-web';
import { useLocale } from '@floway-dev/web-i18n';
import { callApi, dateTime, shortDate } from '@floway-dev/web-lib';
import { OutcomeMessageBar, ResourceListActions, SECTION_STACK_CLASS, SectionHeader, useRefresh } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

export function CopilotQuotaCard({ readOnly = false, record }: {
  readOnly?: boolean | undefined;
  record: CopilotRecord;
}) {
  const { t } = useTranslation();
  const quotaDisplay = useQuotaDisplay();
  const locale = useLocale();
  // A manual refresh is persisted server-side too; the local copy only avoids
  // re-fetching the record to display it. The persisted snapshot is whatever
  // source saw the seat last -- the data plane harvests one from every upstream
  // response, so it is normally current without anyone pressing anything.
  const [refreshed, setRefreshed] = useState<CopilotQuotaSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const quota = refreshed ?? copilotQuota(record);
  const buckets = shownBuckets(readBuckets(quota));

  const { refresh: load, refreshing: loading } = useRefresh(useCallback(async (signal: AbortSignal) => {
    setError(null);
    const { data, error: failure } = await callApi(
      () => copilotApi.quota.$post(
        { json: { record: { id: record.id, kind: 'copilot', config: record.config, state: record.state ?? null } } },
        { init: { signal } },
      ),
    );
    if (signal.aborted) return;
    if (failure) {
      setError(failure.message);
      return;
    }
    setRefreshed(data ?? null);
  }, [record]));

  // `reset_at` is an instant, but always a day boundary.
  const resets = quota?.reset_at == null ? null : shortDate(quota.reset_at, locale);

  return <section className={SECTION_STACK_CLASS}>
    <SectionHeader level={3} title={t('upstreamVendors.copilot.editor.quota.title')} actions={!readOnly &&
      <ResourceListActions
        appearance="subtle"
        onRefresh={() => void load()}
        refreshLabel={t(`upstreamVendors.copilot.editor.quota.${quota ? 'refresh' : 'load'}`)}
        refreshing={loading}
      />
    } />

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

    {/* The reset date leads because a narrow row stacks these two, and alone on
        a line it is the one worth reading first. */}
    {quota && <div className="flex flex-wrap items-baseline justify-between gap-x-3">
      {resets !== null && <Text size={200} className="text-fui-fg3">
        {t('upstreamVendors.copilot.editor.quota.resets', { date: resets })}
      </Text>}
      <Text size={200} className="text-fui-fg3">
        {t('upstreamVendors.copilot.editor.quota.observed', { time: dateTime(quota.observed_at, locale) })}
      </Text>
    </div>}

    {!quota && !loading && <Text size={200} className="text-fui-fg3">{t('upstreamVendors.copilot.editor.quota.empty')}</Text>}

    {error && <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>}
  </section>;
}
