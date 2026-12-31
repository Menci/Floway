import type { SlotRenderFunction } from '@fluentui/react-components';
import { PeopleRegular, PersonRegular } from '@fluentui/react-icons';
import { useRef, useState } from 'react';
import type { ComponentProps } from 'react';

import { useTranslation } from '../../i18n/translation';
import { GroupAvatar, GroupIdentity } from '../groups/identity';
import { UserAvatar } from '../users/avatar';
import { UserIdentity } from '../users/identity';
import { findPrincipal, parsePrincipal, principalKey } from './principals';
import type { ScopeExpressionData } from './scope-expression';
import type { AccessPrincipal } from '@floway-dev/gateway-access-control';
import { Combobox } from '@floway-dev/web-ui';
import { Option, OptionGroup } from '@floway-dev/web-winui';

export function PrincipalIdentity({ data, principal }: { data: ScopeExpressionData; principal: AccessPrincipal }) {
  const { t } = useTranslation();
  const resolved = findPrincipal(principal, data);
  if (resolved?.kind === 'group') return <GroupIdentity group={resolved.entity} />;
  if (resolved?.kind === 'user') return <UserIdentity email={resolved.entity.email} isAdmin={resolved.entity.isAdmin} username={resolved.entity.username} />;
  const Icon = principal.kind === 'group' ? PeopleRegular : PersonRegular;
  return <span className="floway-identity text-fui-fg2"><Icon />{t('permissions.scope.unknown', { id: String(principal.id) })}</span>;
}

export function PrincipalPicker({ clearable = false, data, disabled = false, includeAll = false, label, onChange, value }: {
  clearable?: boolean | undefined;
  data: ScopeExpressionData;
  disabled?: boolean | undefined;
  includeAll?: boolean | undefined;
  label: string;
  onChange: (value: AccessPrincipal | null) => void;
  value: AccessPrincipal | null;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const needle = (query ?? '').trim().toLowerCase();
  const users = data.users.filter(user => user.username.toLowerCase().includes(needle));
  const groups = data.groups.filter(group => group.name.toLowerCase().includes(needle));
  const resolved = findPrincipal(value, data);
  const selectedLabel = value === null
    ? (includeAll ? t('permissions.filters.allPrincipals') : '')
    : (resolved ? (resolved.kind === 'user' ? resolved.entity.username : resolved.entity.name) : t('permissions.scope.unknown', { id: String(value.id) }));
  const renderRoot: SlotRenderFunction<ComponentProps<'div'>> = (Component, props) => <Component {...props}>
    {resolved && <span aria-hidden className="floway-principal-picker-avatar">
      {resolved.kind === 'group'
        ? <GroupAvatar group={resolved.entity} />
        : <UserAvatar email={resolved.entity.email} username={resolved.entity.username} />}
    </span>}
    {props.children}
  </Component>;
  return <Combobox
    aria-label={label}
    autoComplete="off"
    className="w-full floway-principal-picker"
    clearAction={clearable && value !== null ? {
      label: t('permissions.filters.clearPrincipal'),
      onClear: () => { onChange(null); setQuery(null); setOpen(false); inputRef.current?.focus(); },
    } : undefined}
    disabled={disabled}
    emptyMessage={t('permissions.filters.noPrincipals')}
    listWidth="content"
    onChange={event => { setQuery(event.target.value); setOpen(true); }}
    onOpenChange={(_, event) => { setOpen(event.open); if (!event.open) setQuery(null); }}
    onOptionSelect={(_, event) => {
      if (!event.optionValue) return;
      onChange(event.optionValue === 'all' ? null : parsePrincipal(event.optionValue));
      setQuery(null);
      setOpen(false);
    }}
    open={open}
    ref={inputRef}
    root={{ children: renderRoot }}
    selectedOptions={[value === null ? 'all' : principalKey(value)]}
    spellCheck={false}
    value={query ?? selectedLabel}
  >
    {includeAll && !needle && <Option value="all">{t('permissions.filters.allPrincipals')}</Option>}
    {users.length > 0 && <OptionGroup label={t('directory.users.tabs.users')}>
      {users.map(user => <Option key={user.id} text={user.username} value={`user:${user.id}`}><PrincipalIdentity data={data} principal={{ kind: 'user', id: user.id }} /></Option>)}
    </OptionGroup>}
    {groups.length > 0 && <OptionGroup label={t('directory.users.tabs.groups')}>
      {groups.map(group => <Option key={group.id} text={group.name} value={`group:${group.id}`}><PrincipalIdentity data={data} principal={{ kind: 'group', id: group.id }} /></Option>)}
    </OptionGroup>}
  </Combobox>;
}
