import type { ControlPlaneGroup } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { GroupIdentity } from './identity';
import { FieldClearIcon, TagCombobox } from '@floway-dev/web-ui';
import { Tag, Text } from '@floway-dev/web-winui';

export type GroupOption = Pick<ControlPlaneGroup, 'id' | 'name' | 'hue'> & { memberCount: number };

export function GroupsCombobox({
  allSelectedMessage,
  disabled,
  groups,
  label,
  onChange,
  placeholder,
  removeLabel,
  unavailableLabel,
  value,
}: {
  allSelectedMessage: string;
  disabled: boolean;
  groups: readonly GroupOption[];
  label: string;
  onChange: (ids: number[]) => void;
  placeholder: string;
  removeLabel: (name: string) => string;
  unavailableLabel?: ((id: number) => string) | undefined;
  value: readonly number[];
}) {
  const { t } = useTranslation();
  const byId = new Map(groups.map(group => [String(group.id), group]));
  const options = groups.map(group => ({ value: String(group.id), label: group.name }));
  const selectedValues = value.map(String);
  const selectedActiveCount = selectedValues.filter(id => byId.has(id)).length;
  return <TagCombobox
    disabled={disabled}
    emptyMessage={groups.length === 0 ? t('directory.groups.empty') : selectedActiveCount === groups.length ? allSelectedMessage : t('directory.groups.noMatches')}
    label={label}
    onChange={ids => onChange(ids.map(Number))}
    options={options}
    placeholder={placeholder}
    renderOption={option => {
      const group = byId.get(option.value)!;
      return <span className="flex flex-1 items-center justify-between gap-3 min-w-0">
        <GroupIdentity group={group} />
        <Text className="text-fui-fg2 flex-none tabular-nums" size={200}>{t('directory.groups.members.count', { count: group.memberCount })}</Text>
      </span>;
    }}
    renderTag={option => {
      const group = byId.get(option.value)!;
      return <Tag
        appearance="outline"
        className="floway-identity-token max-w-full"
        disabled={disabled}
        dismissIcon={{ 'aria-label': removeLabel(option.label), children: <FieldClearIcon /> }}
        key={option.value}
        size="small"
        value={option.value}
      ><GroupIdentity group={group} /></Tag>;
    }}
    renderUnknownTag={id => {
      const name = unavailableLabel?.(Number(id)) ?? id;
      return <Tag
        appearance="outline"
        className="floway-identity-token max-w-full"
        disabled={disabled}
        dismissIcon={{ 'aria-label': removeLabel(name), children: <FieldClearIcon /> }}
        key={id}
        size="small"
        value={id}
      ><Text block className="text-fui-fg3" size={200} truncate wrap={false}>{name}</Text></Tag>;
    }}
    value={selectedValues}
  />;
}
