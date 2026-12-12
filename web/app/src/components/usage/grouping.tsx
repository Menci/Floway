import { InfoRegular } from '@fluentui/react-icons';

import type { UsageGroupBy } from './types';
import { useTranslation } from '../../i18n/translation';
import { TelemetryGroupByField, type TelemetryDimension } from '../telemetry/dimension-controls';
import { CONTROL_ROW_CLASS } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Button, Tooltip } = fluentComponents;

export function UsageGrouping({ disabled, dimensions, groupBy, onChange }: {
  disabled: boolean;
  dimensions: readonly TelemetryDimension<UsageGroupBy>[];
  groupBy: UsageGroupBy;
  onChange: (next: UsageGroupBy) => void;
}) {
  const { t } = useTranslation();
  return <TelemetryGroupByField
    disabled={disabled}
    dimensions={dimensions}
    groupBy={groupBy}
    groupByAdornment={groupBy === 'keyId' && <Tooltip content={t('monitoring.usage.apiKeyScopeInfo')} relationship="description">
      <Button appearance="subtle" aria-label={t('monitoring.usage.apiKeyScopeLabel')} className={CONTROL_ROW_CLASS} icon={<InfoRegular />} />
    </Tooltip>}
    groupByLabel={t('monitoring.usage.groupBy.label')}
    onGroupByChange={onChange}
  />;
}
