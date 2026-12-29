import { useTranslation } from '../../i18n/translation';
import type { DirectoryGroupOption } from '../users/directory';
import { GroupIdentity } from './identity';
import { FieldClearIcon, TagCombobox } from '@floway-dev/web-ui';
import { Field, Tag, Text } from '@floway-dev/web-winui';

export function GroupsCombobox({
  disabled,
  groups,
  label,
  onChange,
  placeholder,
  unavailableLabel,
  value,
}: {
  disabled: boolean;
  groups: readonly DirectoryGroupOption[];
  label: string;
  onChange: (ids: string[]) => void;
  placeholder?: string | undefined;
  unavailableLabel?: ((id: string) => string) | undefined;
  value: string[];
}) {
  const { t } = useTranslation();
  const byId = new Map(groups.map(group => [String(group.id), group]));
  const unavailableOptions = unavailableLabel === undefined
    ? []
    : value
        .filter(id => !byId.has(id))
        .map(id => ({ value: id, label: unavailableLabel(id) }));
  const options = [
    ...groups.map(group => ({ value: String(group.id), label: group.name })),
    ...unavailableOptions,
  ];
  const selectedActiveCount = value.filter(id => byId.has(id)).length;
  return <TagCombobox
    disabled={disabled}
    emptyMessage={t(groups.length === 0 ? 'directory.groups.empty' : selectedActiveCount === groups.length ? 'directory.groups.allJoined' : 'directory.groups.noMatches')}
    label={label}
    onChange={onChange}
    options={options}
    placeholder={placeholder ?? t('directory.groups.searchJoin')}
    renderOption={option => {
      const group = byId.get(option.value)!;
      return <span className="flex flex-1 items-center justify-between gap-3 min-w-0">
        <GroupIdentity group={group} />
        <Text className="text-fui-fg2 flex-none tabular-nums" size={200}>{t('directory.groups.members.count', { count: group.memberCount })}</Text>
      </span>;
    }}
    renderTag={option => {
      const group = byId.get(option.value);
      return <Tag
        appearance="outline"
        className="floway-identity-token max-w-full"
        disabled={disabled}
        dismissIcon={{ 'aria-label': t('directory.groups.actions.leave', { name: option.label }), children: <FieldClearIcon /> }}
        key={option.value}
        size="small"
        value={option.value}
      >{group ? <GroupIdentity group={group} /> : <Text block className="text-fui-fg3" size={200} truncate wrap={false}>{option.label}</Text>}</Tag>;
    }}
    value={value}
  />;
}

export function UserGroupsField({ disabled, groups, onChange, value }: {
  disabled: boolean;
  groups: readonly DirectoryGroupOption[];
  onChange: (ids: string[]) => void;
  value: string[];
}) {
  const { t } = useTranslation();
  const label = t('directory.users.table.groups');
  return <Field label={label}><GroupsCombobox disabled={disabled} groups={groups} label={label} onChange={onChange} value={value} /></Field>;
}
