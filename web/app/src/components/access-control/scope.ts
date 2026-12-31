import type { ScopeExpressionData } from './scope-expression';
import {
  accessScopeKey,
  accessScopeSchema,
  type AccessScope,
} from '@floway-dev/gateway-access-control';

export type ScopeKind = 'self' | 'upstream' | 'user' | 'group';

export const parseScope = (value: string | null): AccessScope | null =>
  value === null ? null : accessScopeSchema.parse(JSON.parse(value));

export function scopeKind(scope: AccessScope): ScopeKind;
export function scopeKind(scope: AccessScope | null): ScopeKind | null;
export function scopeKind(scope: AccessScope | null): ScopeKind | null {
  if (scope === null) return null;
  switch (scope.kind) {
  case 'upstreams':
  case 'upstream':
  case 'upstreamModel': return 'upstream';
  case 'users':
  case 'user': return 'user';
  case 'groups':
  case 'group': return 'group';
  case 'self': return 'self';
  }
}

export const collectionScope = (kind: ScopeKind | null): AccessScope | null => {
  switch (kind) {
  case 'upstream': return { kind: 'upstreams' };
  case 'user': return { kind: 'users' };
  case 'group': return { kind: 'groups' };
  case 'self': return { kind: 'self' };
  case null: return null;
  }
};

export const hasUpstreamInstance = (
  scope: AccessScope | null,
): scope is Extract<AccessScope, { kind: 'upstream' | 'upstreamModel' }> =>
  scope?.kind === 'upstream' || scope?.kind === 'upstreamModel';

export const scopeResourceId = (scope: AccessScope): string => {
  switch (scope.kind) {
  case 'upstreamModel':
  case 'upstream': return scope.upstreamId;
  case 'user': return String(scope.userId);
  case 'group': return String(scope.groupId);
  case 'self':
  case 'upstreams':
  case 'users':
  case 'groups': return '';
  }
};

export const scopeResourceName = (scope: AccessScope, data: Pick<ScopeExpressionData, 'groups' | 'upstreams' | 'users'>): string | undefined => {
  if (hasUpstreamInstance(scope)) return data.upstreams.find(upstream => upstream.id === scope.upstreamId)?.name;
  if (scope.kind === 'user') return data.users.find(user => user.id === scope.userId)?.username;
  if (scope.kind === 'group') return data.groups.find(group => group.id === scope.groupId)?.name;
  return undefined;
};

export const scopeContains = (outer: AccessScope | null, inner: AccessScope, data: Pick<ScopeExpressionData, 'groups'>): boolean => {
  if (outer === null || accessScopeKey(outer) === accessScopeKey(inner)) return true;
  switch (outer.kind) {
  case 'upstreams': return hasUpstreamInstance(inner);
  case 'upstream': return inner.kind === 'upstreamModel' && outer.upstreamId === inner.upstreamId;
  case 'upstreamModel': return outer.model.kind === 'regex' && inner.kind === 'upstreamModel'
    && inner.model.kind === 'exact' && inner.upstreamId === outer.upstreamId && new RegExp(outer.model.value).test(inner.model.value);
  case 'users': return inner.kind === 'user';
  case 'groups': return inner.kind === 'group';
  case 'group': return inner.kind === 'user' && data.groups.some(group => group.id === outer.groupId && group.memberIds.includes(inner.userId));
  case 'user':
  case 'self': return false;
  }
};
