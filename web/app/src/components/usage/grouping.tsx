import { useTranslation } from '../../i18n/translation';
import { MonitoringGroupByField, type MonitoringDimension } from '../monitoring/dimension-controls';
import type { UsageGroupBy } from './types';

export function UsageGrouping({ disabled, dimensions, groupBy, onChange }: {
  disabled: boolean;
  dimensions: readonly MonitoringDimension<UsageGroupBy>[];
  groupBy: UsageGroupBy;
  onChange: (next: UsageGroupBy) => void;
}) {
  const { t } = useTranslation();
  return <MonitoringGroupByField
    disabled={disabled}
    dimensions={dimensions}
    groupBy={groupBy}
    groupByLabel={t('monitoring.usage.groupBy.label')}
    onGroupByChange={onChange}
    scopeInfo={groupBy === 'keyId' && {
      info: t('monitoring.usage.apiKeyScopeInfo'),
      label: t('monitoring.usage.apiKeyScopeLabel'),
    }}
  />;
}
