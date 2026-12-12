import type { TFunction } from '../../i18n/translation';
import {
  permissionsForScope,
  type AccessPermission,
  type AccessScope,
  type AccessValues,
} from '@floway-dev/access-control';
import type { BadgeTone } from '@floway-dev/web-ui';

export const ACCESS_PERMISSIONS: readonly AccessPermission[] = ['Model.Use', 'Upstream.Audit', 'Upstream.Edit', 'User.Audit', 'Permission.Audit'];
export type PermissionState = 'on' | 'off' | 'models' | 'full';
export const permissionState = (value: NonNullable<AccessValues[AccessPermission]>): PermissionState => typeof value === 'boolean' ? value ? 'on' : 'off' : value;
export const permissionTone = (value: NonNullable<AccessValues[AccessPermission]>): BadgeTone => value === 'models'
  ? 'accent' : value === true || value === 'full' ? 'success' : 'neutral';
export const permissionValueLabel = (value: NonNullable<AccessValues[AccessPermission]>, t: TFunction): string => typeof value === 'boolean'
  ? t(value ? 'permissions.states.on' : 'permissions.states.off')
  : t(`permissions.states.${value}`);
export const scopePermissions = (scope: AccessScope | null): readonly AccessPermission[] =>
  scope === null ? [] : permissionsForScope(scope);
export const filterScopeValues = (scope: AccessScope | null, values: AccessValues): AccessValues => {
  const allowed = scopePermissions(scope);
  return Object.fromEntries(Object.entries(values).filter(([permission]) => allowed.includes(permission as AccessPermission))) as AccessValues;
};
