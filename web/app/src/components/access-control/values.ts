import type { TFunction } from '../../i18n/translation';
import {
  permissionsForScope,
  type AccessPermission,
  type AccessScope,
  type AccessValues,
} from '@floway-dev/gateway-access-control';
import type { BadgeTone } from '@floway-dev/web-ui';

export type PermissionState = 'on' | 'off' | 'models' | 'full';
export type PermissionValue = NonNullable<AccessValues[AccessPermission]>;

export const permissionState = (value: PermissionValue): PermissionState =>
  typeof value === 'boolean' ? (value ? 'on' : 'off') : value;
export const permissionTone = (value: PermissionValue): BadgeTone =>
  value === 'models' ? 'accent' : value === true || value === 'full' ? 'success' : 'neutral';
export const permissionValueLabel = (value: PermissionValue, t: TFunction): string =>
  t(`permissions.states.${permissionState(value)}`);
export const filterScopeValues = (scope: AccessScope | null, values: AccessValues): AccessValues => {
  const allowed = scope ? permissionsForScope(scope) : [];
  return Object.fromEntries(Object.entries(values).filter(([permission]) => allowed.includes(permission as AccessPermission))) as AccessValues;
};
