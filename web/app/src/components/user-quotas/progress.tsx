import { useTranslation } from '../../i18n/translation';
import type { Quota } from './data';
import { useLocale } from '@floway-dev/web-i18n';
import { ProgressBar, Text, makeStyles, mergeClasses } from '@floway-dev/web-winui';

const useStyles = makeStyles({
  brand: { color: 'var(--winui-accent-text-fill-primary)' },
  success: { color: 'var(--winui-system-fill-success)' },
  warning: { color: 'var(--winui-system-fill-caution)' },
  error: { color: 'var(--winui-system-fill-critical)' },
});

export function QuotaProgress({ quota }: { quota: Quota }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const styles = useStyles();
  const ratio = Number(quota.ratio);
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 });
  const shownPercent = percent.format(quota.ratio as `${number}`);
  const label = quota.severity === 'error' && shownPercent === percent.format(1) ? t('quotas.progress.overLimit') : shownPercent;
  const usd = new Intl.NumberFormat(locale, {
    style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 12,
  });

  return <div className="grid gap-1 min-w-0" data-quota-level={quota.severity}>
    <div className="flex flex-wrap justify-between items-baseline gap-x-3 min-w-0 tabular-nums [overflow-wrap:anywhere]">
      <Text size={200} className="text-fui-fg2">{t('quotas.progress.cost', {
        spent: usd.format(quota.spentUsd as `${number}`),
        limit: usd.format(quota.limitUsd as `${number}`),
      })}</Text>
      <Text size={300} weight="semibold" className={mergeClasses('ml-auto', styles[quota.severity])}>{label}</Text>
    </div>
    <ProgressBar
      aria-label={t('quotas.progress.label')}
      aria-valuetext={label}
      color={quota.severity}
      max={100}
      thickness="large"
      value={Math.min(100, ratio * 100)}
    />
    {quota.enforce && <Text size={200} className="text-fui-fg2 tabular-nums [overflow-wrap:anywhere]">
      {t('quotas.enforcement.amount', { amount: usd.format((quota.hardLimitUsd ?? quota.limitUsd) as `${number}`) })}
    </Text>}
    {quota.unpriced && <Text size={200} className="text-fui-fg2">{t('quotas.progress.unpriced')}</Text>}
    {quota.partialHistory && <Text size={200} className="text-fui-fg2">{t('quotas.progress.partialHistory')}</Text>}
  </div>;
}
