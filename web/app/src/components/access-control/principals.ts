import type { AccessRecord, PermissionsGroup, PermissionsUser } from '../../api/types';
import type { ScopeExpressionData } from './scope-expression';
import type { AccessPrincipal } from '@floway-dev/gateway-access-control';

type PrincipalDirectory = Pick<ScopeExpressionData, 'groups' | 'users'>;

export type ResolvedPrincipal =
  | { kind: 'user'; entity: PermissionsUser }
  | { kind: 'group'; entity: PermissionsGroup };

export const principalKey = (principal: AccessPrincipal) => `${principal.kind}:${principal.id}`;

export const parsePrincipal = (value: string): AccessPrincipal | null => {
  const match = /^(user|group):([1-9]\d*)$/.exec(value);
  if (match === null) return null;
  const kind = match[1] as AccessPrincipal['kind'];
  const id = Number(match[2]);
  return Number.isSafeInteger(id) ? { kind, id } : null;
};

export const findPrincipal = (principal: AccessPrincipal | null, data: PrincipalDirectory): ResolvedPrincipal | undefined => {
  if (principal?.kind === 'user') {
    const entity = data.users.find(user => user.id === principal.id);
    return entity && { kind: 'user', entity };
  }
  if (principal?.kind === 'group') {
    const entity = data.groups.find(group => group.id === principal.id);
    return entity && { kind: 'group', entity };
  }
  return undefined;
};

export const principalName = (principal: AccessPrincipal, data: PrincipalDirectory): string => {
  const resolved = findPrincipal(principal, data);
  return (resolved?.kind === 'user' ? resolved.entity.username : resolved?.entity.name) ?? String(principal.id);
};

export const filterPrincipalRecords = (
  records: readonly AccessRecord[],
  principal: AccessPrincipal | null,
  data: Pick<ScopeExpressionData, 'users'>,
): AccessRecord[] => {
  if (principal === null) return [...records];
  const groupIds = new Set(principal.kind === 'user' ? data.users.find(user => user.id === principal.id)?.groupIds : undefined);
  const key = principalKey(principal);
  return records.filter(record => principalKey(record.principal) === key
    || (principal.kind === 'user' && record.principal.kind === 'group' && groupIds.has(record.principal.id)));
};
