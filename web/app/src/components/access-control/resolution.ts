import type { AccessRecord } from '../../api/types';
import type { TFunction } from '../../i18n/translation';
import { orderedRecords } from './order';
import { filterPrincipalRecords, principalName } from './principals';
import { scopeContains, scopeKind, scopeResourceName } from './scope';
import type { ScopeExpressionData } from './scope-expression';
import { permissionValueLabel } from './values';
import {
  accessScopeKey,
  resolveEffectiveAssignments,
  type AccessPermission,
  type AccessPrincipal,
  type AccessResolution,
  type AccessScope,
  type PermissionDecisions,
} from '@floway-dev/gateway-access-control';

export const resolveAccess = ({ data, excludeRecordId, principal, records, scope }: {
  data: Pick<ScopeExpressionData, 'users'>;
  excludeRecordId?: number | undefined;
  principal: AccessPrincipal | null;
  records: readonly AccessRecord[];
  scope: AccessScope | null;
}): AccessResolution | null => {
  if (principal === null || scope === null || scope.kind === 'self') return null;
  const user = principal.kind === 'user' ? data.users.find(candidate => candidate.id === principal.id) : undefined;
  const targetGroups = new Set(scope.kind === 'user' && principal.kind === 'user' && scope.userId === principal.id ? user?.groupIds : undefined);

  return resolveEffectiveAssignments({
    records: filterPrincipalRecords(records, principal, data).filter(record => record.id !== excludeRecordId),
    scope,
    targetGroups,
    isAdmin: Boolean(user?.isAdmin),
    subjectUserId: principal.kind === 'user' ? principal.id : undefined,
  });
};

export const selectPermissionRules = ({ records, principal, scope, showEffective, data }: {
  records: readonly AccessRecord[];
  principal: AccessPrincipal | null;
  scope: AccessScope | null;
  showEffective: boolean;
  data: ScopeExpressionData;
}): { records: AccessRecord[]; decisions: Map<number, PermissionDecisions> | null } => {
  const resolution = showEffective ? resolveAccess({ data, principal, records, scope }) : null;
  if (resolution !== null) {
    return {
      records: orderedRecords(resolution.records),
      decisions: new Map(resolution.decisions.map(row => [row.recordId, row.permissions])),
    };
  }
  return {
    records: orderedRecords(filterPrincipalRecords(records, principal, data).filter(record => scopeContains(scope, record.scope, data))),
    decisions: null,
  };
};

export const permissionSearchText = (record: AccessRecord, data: ScopeExpressionData, t: TFunction): string => {
  const { scope } = record;
  return [
    principalName(record.principal, data),
    scope.kind,
    accessScopeKey(scope),
    scopeResourceName(scope, data) ?? '',
    t(`permissions.scope.kinds.${scopeKind(scope)}`),
    scope.kind === 'upstreamModel' ? scope.model.value : '',
    ...Object.entries(record.values).flatMap(([key, value]) => {
      if (value === undefined) return [];
      const permission = key as AccessPermission;
      const label = t(`permissions.columns.${permission}`);
      const level = permissionValueLabel(value, t);
      return [permission, label, level, t('permissions.permissionWithLevel', { permission: label, level })];
    }),
  ].join(' ').toLowerCase();
};
