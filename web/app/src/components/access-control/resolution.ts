import { filterPrincipalRecords, principalGroupIds } from './principals';
import type { ScopeExpressionData } from './scope-expression';
import type { AccessRecord } from '../../api/types';
import {
  resolveEffectiveAssignments,
  type AccessPrincipal,
  type AccessResolution,
  type AccessScope,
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
  const groupIds = new Set(principalGroupIds(principal, data));
  const isSelfUser = scope.kind === 'user' && principal.kind === 'user' && scope.userId === principal.id;
  const targetGroups = isSelfUser ? groupIds : new Set<number>();
  const principalRecords = filterPrincipalRecords(records, principal, data)
    .filter(record => record.id !== excludeRecordId);

  return resolveEffectiveAssignments({
    records: principalRecords,
    scope,
    targetGroups,
    isAdmin: Boolean(user?.isAdmin),
    subjectUserId: principal.kind === 'user' ? principal.id : undefined,
  });
};
