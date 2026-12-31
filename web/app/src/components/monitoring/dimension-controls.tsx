import { InfoRegular } from '@fluentui/react-icons';
import { useId, type ReactNode } from 'react';

import { monitoringDimensionExcludedByGroup } from './filter-state';
import { CONTROL_ROW_CLASS, Dropdown, MultiselectCombobox, type MultiselectOption } from '@floway-dev/web-ui';
import { Button, Field, Option, Tooltip } from '@floway-dev/web-winui';

export interface MonitoringDimension<Key extends string> {
  key: Key;
  groupLabel: string;
  filterLabel: string;
  allLabel: string;
  options: readonly MultiselectOption[];
  selectionLabel?: (values: readonly string[]) => string;
}

export function MonitoringGroupByField<Key extends string>({
  disabled,
  dimensions,
  groupBy,
  groupByAdornment,
  groupByLabel,
  onGroupByChange,
  scopeInfo,
}: {
  disabled: boolean;
  dimensions: readonly Pick<MonitoringDimension<Key>, 'key' | 'groupLabel'>[];
  groupBy: Key;
  groupByAdornment?: ReactNode | undefined;
  groupByLabel: string;
  onGroupByChange: (key: Key) => void;
  scopeInfo?: { info: string; label: string } | false | undefined;
}) {
  const groupByLabelId = useId();
  const selectedGroup = dimensions.find(dimension => dimension.key === groupBy);
  if (!selectedGroup) throw new RangeError(`Unknown monitoring grouping dimension: ${groupBy}`);

  return <Field className="w-[160px] flex-none" label={<span id={groupByLabelId}>{groupByLabel}</span>}>
    <div aria-labelledby={groupByLabelId} className="flex items-center gap-2" role="group">
      <Dropdown
        aria-label={groupByLabel}
        className="flex-1"
        disabled={disabled}
        selectedOptions={[groupBy]}
        value={selectedGroup.groupLabel}
        onOptionSelect={(_, data) => data.optionValue !== undefined && onGroupByChange(data.optionValue as Key)}
      >
        {dimensions.map(dimension => <Option key={dimension.key} value={dimension.key}>{dimension.groupLabel}</Option>)}
      </Dropdown>
      {scopeInfo && (
        <Tooltip content={scopeInfo.info} relationship="description">
          <Button appearance="subtle" aria-label={scopeInfo.label} className={CONTROL_ROW_CLASS} icon={<InfoRegular />} />
        </Tooltip>
      )}
      {groupByAdornment}
    </div>
  </Field>;
}

export function MonitoringFilterFields<Key extends string>({
  disabled,
  dimensions,
  filters,
  groupBy,
  onFilterChange,
  selectedLabel,
}: {
  disabled: boolean;
  dimensions: readonly MonitoringDimension<Key>[];
  filters: Record<Key, readonly string[]>;
  groupBy: Key;
  onFilterChange: (key: Key, values: string[]) => void;
  selectedLabel: (count: number) => string;
}) {
  return <>
    {dimensions
      .filter(dimension => !monitoringDimensionExcludedByGroup(groupBy, dimension.key))
      .map(dimension => <Field className="min-w-[150px] flex-[1_1_150px]" key={dimension.key} label={dimension.filterLabel}>
        <MultiselectCombobox
          className="w-full"
          clearLabel={dimension.allLabel}
          disabled={disabled}
          onChange={values => onFilterChange(dimension.key, values)}
          options={dimension.options}
          placeholder={filters[dimension.key].length === 0
            ? dimension.allLabel
            : dimension.selectionLabel?.(filters[dimension.key]) ?? selectedLabel(filters[dimension.key].length)}
          value={filters[dimension.key]}
        />
      </Field>)}
  </>;
}
