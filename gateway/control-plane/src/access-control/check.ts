import { type AccessCheck, type AccessRequirement, type AccessResolver, type AccessTarget, createAccessResolver } from '@floway-dev/gateway-access-control';
import { permissionsForScope } from '@floway-dev/gateway-access-control';
import { getRepo } from '@floway-dev/gateway-repo';
import type { User } from '@floway-dev/gateway-repo';

const assertCompatible = (target: AccessTarget, requirement: AccessRequirement): void => {
  const compatible = permissionsForScope(target).includes(requirement.permission);
  if (!compatible) throw new Error(`${requirement.permission} is not valid for ${target.kind}`);
};

export const loadSubjectAccessResolver = async (subject: User): Promise<AccessResolver> => {
  const repo = getRepo();
  const subjectGroupIds = await repo.groups.listIdsByUserId(subject.id);
  const principals = [{ kind: 'user' as const, id: subject.id }, ...subjectGroupIds.map(id => ({ kind: 'group' as const, id }))];
  const records = await repo.accessRecords.listByPrincipals(principals);
  return createAccessResolver(records);
};

export const checkMany = async (
  subject: User,
  checks: readonly AccessCheck[],
): Promise<boolean[]> => {
  for (const check of checks) assertCompatible(check.target, check.requirement);
  const bypass = checks.map(({ target, requirement }) => subject.isAdmin
    || (requirement.permission === 'User.Audit' && target.kind === 'user' && target.userId === subject.id));
  if (bypass.every(Boolean)) return bypass;

  const repo = getRepo();
  const targetUserIds = [...new Set(checks.flatMap(check => check.target.kind === 'user' ? [check.target.userId] : []))];
  const subjectGroupIds = await repo.groups.listIdsByUserId(subject.id);
  const principals = [{ kind: 'user' as const, id: subject.id }, ...subjectGroupIds.map(id => ({ kind: 'group' as const, id }))];
  const [records, targetMemberships] = await Promise.all([
    repo.accessRecords.listByPrincipals(principals),
    repo.groups.listIdsByUserIds(targetUserIds),
  ]);
  const resolver = createAccessResolver(records);
  return checks.map(({ target, requirement }, index) => {
    if (bypass[index]) return true;
    const targetGroups = target.kind === 'user'
      ? new Set(targetMemberships.get(target.userId)!)
      : new Set<number>();
    return resolver.satisfies(target, requirement, { targetGroups, subjectUserId: subject.id });
  });
};
