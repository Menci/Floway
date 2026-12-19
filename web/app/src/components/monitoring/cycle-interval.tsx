import { useTranslation } from '../../i18n/translation';
import { dashboardInterval, isResetRange, type DashboardRange } from './dashboard-time';
import { numericDateTime } from '@floway-dev/web-lib';
import { Text } from '@floway-dev/web-winui';

export function CycleInterval({ range, loadedAt }: { range: DashboardRange; loadedAt: number }) {
  const { t } = useTranslation();
  if (!isResetRange(range)) return null;
  const interval = dashboardInterval(range, loadedAt);
  return <Text as="p" className="min-w-0 text-right text-fui-fg2" size={200}>
    {t('monitoring.controls.resetCycle.chartHours', {
      start: numericDateTime(new Date(interval.start)),
      end: numericDateTime(new Date(interval.end)),
    })}
  </Text>;
}
