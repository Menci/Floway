import type { Context } from 'hono';
import type { ZodType } from 'zod';

import { checkMany } from '../access-control/check.ts';
import {
  compareApiKeysByName,
  parseMetricsHour,
  METRICS_HOUR_MS,
  type MetricsBucketGranularity,
  metricsHourKey,
  type MonitoringOverviewSnapshot,
} from '@floway-dev/gateway-contracts';
import { type ApiKey, type OverviewBucket, overviewBucketId, type StoredUpstreamMeta, type User, getRepo } from '@floway-dev/gateway-repo';
import { userFromContext } from '@floway-dev/gateway-runtime';
import type { CtxWithQuery } from '@floway-dev/gateway-runtime';

interface MonitoringOverviewQuery {
  start?: string;
  end?: string;
  bucket?: MetricsBucketGranularity;
  timezone?: string;
  timezone_offset_minutes?: string;
}

export interface MonitoringOverviewWindow {
  start: string;
  end: string;
  bucket: MetricsBucketGranularity;
  timeZone?: string | undefined;
  timezoneOffsetMinutes: number;
}

export const shiftMonitoringHour = (hour: string, count: number): string =>
  metricsHourKey(parseMetricsHour(hour) + count * METRICS_HOUR_MS);

export const planMonitoringSlices = (
  start: string,
  end: string,
  nowHour: string,
  previous: string | undefined,
  bucket: OverviewBucket,
) => {
  const resumeFrom = shiftMonitoringHour(nowHour, -1);
  const nextHour = shiftMonitoringHour(nowHour, 1);
  const coveredEnd = end < nextHour ? end : nextHour;
  const windowEnd = coveredEnd < start ? start : coveredEnd;
  const cursor = windowEnd < resumeFrom ? windowEnd : resumeFrom;
  const resume = previous !== undefined && previous <= cursor;
  const scanStart = resume && previous > start ? previous : start;
  const hourlyBoundaries = resume ? [resumeFrom, nowHour, scanStart] : [resumeFrom, nowHour];
  const hourlyBuckets = [...new Set(hourlyBoundaries
    .filter(hour => hour >= scanStart && hour < windowEnd)
    .map(hour => overviewBucketId(bucket, hour)))];
  return { scanStart, windowEnd, cursor, reset: !resume, hourlyBuckets };
};

export const readMonitoringOverviewWindow = (
  query: MonitoringOverviewQuery,
): { type: 'ok'; value: MonitoringOverviewWindow } | { type: 'error'; error: string } => {
  if (!query.start || !query.end) {
    return { type: 'error', error: 'start and end query parameters are required (e.g. 2026-03-09T00)' };
  }
  try {
    if (parseMetricsHour(query.start) >= parseMetricsHour(query.end)) {
      return { type: 'error', error: 'end must be later than start' };
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { type: 'error', error: 'start and end must be valid UTC hours (e.g. 2026-03-09T00)' };
  }
  const timezoneOffsetMinutes = Number(query.timezone_offset_minutes ?? '0');
  if (!Number.isFinite(timezoneOffsetMinutes) || timezoneOffsetMinutes < -1440 || timezoneOffsetMinutes > 1440) {
    return { type: 'error', error: 'timezone_offset_minutes must be between -1440 and 1440' };
  }
  let timeZone: string | undefined;
  if (query.timezone !== undefined) {
    try {
      timeZone = new Intl.DateTimeFormat('en', { timeZone: query.timezone }).resolvedOptions().timeZone;
    } catch {
      return { type: 'error', error: 'timezone must be an IANA time zone' };
    }
  }
  return {
    type: 'ok',
    value: {
      start: query.start,
      end: query.end,
      bucket: query.bucket ?? 'hour',
      timeZone,
      timezoneOffsetMinutes,
    },
  };
};

export interface MonitoringOverviewIdentity {
  actor: ReturnType<typeof userFromContext>;
  ownedKeys: ApiKey[];
  ownedKeyIds: ReadonlySet<string>;
  ownedKeyNames: ReadonlyMap<string, string>;
  upstreams: StoredUpstreamMeta[];
  users: User[];
  visibleUserIds: ReadonlySet<number>;
  visibleUpstreams: ReadonlySet<string>;
}

export const monitoringOverviewVisibility = (
  identity: MonitoringOverviewIdentity,
  ownedKeysOnly: boolean,
): Pick<MonitoringOverviewSnapshot<never>, 'scope' | 'metadataVisibility'> => {
  // The dashboard compares serialized scopes, so set order is canonical.
  const userIds = [...identity.visibleUserIds].sort((a, b) => a - b);
  const upstreamIds = [...identity.visibleUpstreams].sort();
  return {
    scope: {
      actorId: identity.actor.id,
      ownedKeyIds: [...identity.ownedKeyIds].sort(),
      visibility: ownedKeysOnly ? 'owned-keys' : identity.actor.isAdmin ? 'all' : { userIds, upstreamIds },
    },
    metadataVisibility: { complete: identity.actor.isAdmin, userIds, upstreamIds },
  };
};

export const loadMonitoringOverviewIdentity = async (c: Context): Promise<MonitoringOverviewIdentity> => {
  const actor = userFromContext(c);
  const repo = getRepo();
  const [ownedKeys, users, upstreams] = await Promise.all([
    repo.apiKeys.listByUserIdIncludingDeleted(actor.id),
    repo.users.listIncludingDeleted(),
    repo.upstreams.listMeta(),
  ]);
  const checks = [
    ...users.map(user => ({
      target: { kind: 'user' as const, userId: user.id },
      requirement: { permission: 'User.ViewStats' as const },
    })),
    ...upstreams.map(upstream => ({
      target: { kind: 'upstream' as const, upstreamId: upstream.id },
      requirement: { permission: 'Upstream.View' as const },
    })),
  ];
  const allowed = await checkMany(actor, checks);
  return {
    actor,
    ownedKeys,
    ownedKeyIds: new Set(ownedKeys.map(key => key.id)),
    ownedKeyNames: new Map(ownedKeys.map(key => [key.id, key.name])),
    upstreams,
    users,
    visibleUserIds: new Set(users.filter((_user, index) => allowed[index]).map(user => user.id)),
    visibleUpstreams: new Set(upstreams.filter((_upstream, index) => allowed[users.length + index]).map(upstream => upstream.id)),
  };
};

export const monitoringUpstreamMetadata = (
  identity: MonitoringOverviewIdentity,
  revealedUpstreamIds: readonly string[],
) => {
  const visibleUpstreamIds = new Set([...identity.visibleUpstreams, ...revealedUpstreamIds]);
  return identity.upstreams
    .filter(upstream => visibleUpstreamIds.has(upstream.id))
    .map(upstream => ({ id: upstream.id, name: upstream.name, hue: upstream.hue }))
    .sort((left, right) => left.id.localeCompare(right.id));
};

export const monitoringIdentityError = (
  identity: MonitoringOverviewIdentity,
  keyIds: ReadonlySet<string>,
): { status: 403 | 404; error: string } | null => {
  const unknownKeyId = [...keyIds].find(keyId => !identity.ownedKeyIds.has(keyId));
  return unknownKeyId === undefined ? null : { status: 404, error: 'Unknown filter_key_id' };
};

export const monitoringRecordVisible = (
  identity: MonitoringOverviewIdentity,
  keyId: string,
  upstream: string | null,
  keyToUser: ReadonlyMap<string, number>,
): boolean => identity.actor.isAdmin
  || identity.visibleUserIds.has(keyToUser.get(keyId) ?? 0)
  || (upstream !== null && identity.visibleUpstreams.has(upstream));

export const compareOwnedKeyGroup = (
  identity: MonitoringOverviewIdentity,
  leftId: string,
  rightId: string,
): number => compareApiKeysByName(
  { id: leftId, name: identity.ownedKeyNames.get(leftId) ?? leftId },
  { id: rightId, name: identity.ownedKeyNames.get(rightId) ?? rightId },
);

export const monitoringIdentityMetadata = (
  identity: MonitoringOverviewIdentity,
  revealedUserIds: readonly number[],
) => {
  const visibleUserIds = new Set([...identity.visibleUserIds, ...revealedUserIds]);
  return {
    users: identity.users
      .filter(user => visibleUserIds.has(user.id))
      .map(user => ({ id: user.id, username: user.username }))
      .sort((left, right) => left.id - right.id),
    keys: identity.ownedKeys
      .map(key => ({ id: key.id, name: key.name, createdAt: key.createdAt }))
      .sort(compareApiKeysByName),
  };
};

interface RecordUsageQuery {
  start?: string;
  end?: string;
  key_id?: string;
  include_key_metadata?: string;
  include_user_metadata?: string;
  view: 'all-by-user' | 'self-by-key';
}

export const runRecordUsageEndpoint = async <
  Schema extends ZodType<RecordUsageQuery>,
  RawRecord extends { keyId: string },
  ByKeyRecord extends { keyId: string },
  ByUserRecord extends { userId: number },
>(
  c: CtxWithQuery<Schema>,
  options: {
    label: string;
    validateQuery?: (query: ReturnType<CtxWithQuery<Schema>['req']['valid']>) => string | null;
    loadAll: (start: string, end: string, query: ReturnType<CtxWithQuery<Schema>['req']['valid']>) => Promise<RawRecord[]>;
    loadByKeys: (keyIds: readonly string[], explicitKeyId: string | undefined, start: string, end: string, query: ReturnType<CtxWithQuery<Schema>['req']['valid']>) => Promise<RawRecord[]>;
    upstreamForVisibility: (record: RawRecord) => string | null;
    aggregateByUser: (records: readonly RawRecord[], keyToUser: ReadonlyMap<string, number>) => ByUserRecord[];
    aggregateByKey: (records: readonly RawRecord[]) => ByKeyRecord[];
    attachKeyMetadataAlways?: boolean;
  },
) => {
  const query = c.req.valid('query');
  if (!query.start || !query.end) {
    return c.json({ error: 'start and end query parameters are required (e.g. 2026-03-09T00)' }, 400);
  }
  const extraError = options.validateQuery?.(query) ?? null;
  if (extraError !== null) return c.json({ error: extraError }, 400);
  const { start, end } = query;
  const repo = getRepo();

  if (query.view === 'all-by-user') {
    if (query.key_id !== undefined && query.key_id !== '') {
      return c.json({ error: 'key_id is not allowed in all-by-user mode' }, 400);
    }
    const [rawRecords, keys, identity] = await Promise.all([
      options.loadAll(start, end, query),
      repo.apiKeys.listIncludingDeleted(),
      loadMonitoringOverviewIdentity(c),
    ]);
    const keyToUser = new Map(keys.map(k => [k.id, k.userId] as const));
    const visibleRecords = rawRecords.filter(r => monitoringRecordVisible(identity, r.keyId, options.upstreamForVisibility(r), keyToUser));
    const records = options.aggregateByUser(visibleRecords, keyToUser);
    if (query.include_user_metadata !== '1') return c.json(records);
    const users = monitoringIdentityMetadata(identity, records.map(r => r.userId)).users;
    return c.json({ view: 'all-by-user' as const, records, users });
  }

  const scopeUserId = userFromContext(c).id;
  const keys = await repo.apiKeys.listByUserIdIncludingDeleted(scopeUserId);
  const ownedSet = new Set(keys.map(k => k.id));
  const explicitKeyId = query.key_id === '' ? undefined : query.key_id;
  if (explicitKeyId !== undefined && !ownedSet.has(explicitKeyId)) {
    return c.json({ error: 'Unknown key_id' }, 404);
  }
  const rawRecords = await options.loadByKeys(
    explicitKeyId === undefined ? [...ownedSet] : [explicitKeyId],
    explicitKeyId,
    start,
    end,
    query,
  );
  const aggregated = options.aggregateByKey(rawRecords);
  const keyMap = new Map(keys.map(k => [k.id, k]));
  const attachKeyMetadata = () => aggregated.map(r => {
    const k = keyMap.get(r.keyId);
    if (!k) throw new Error(`${options.label} row references unknown key ${r.keyId} for user ${scopeUserId}`);
    return { ...r, keyName: k.name, keyCreatedAt: k.createdAt };
  });

  if (query.include_key_metadata !== '1') {
    return c.json(options.attachKeyMetadataAlways ? attachKeyMetadata() : aggregated);
  }
  const keyMetadata = keys
    .map(k => ({ id: k.id, name: k.name, createdAt: k.createdAt }))
    .sort(compareApiKeysByName);
  return c.json({
    view: 'self-by-key' as const,
    records: attachKeyMetadata(),
    keys: keyMetadata,
  });
};
