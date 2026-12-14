import type { DisplayUsageRecord, UsageGroupBy, UsageOverviewResponse } from './types';
import {
  compareApiKeysByName,
  sortApiKeyIdsByName,
  sortApiKeysByName,
  type TokenUsageOverviewBucket,
  type TokenUsageOverviewResponse,
  usageUpstreamFromDimensionValue,
} from '@floway-dev/gateway-contracts';
import { addDecimalStrings } from '@floway-dev/pricing';

type UsageAxis = keyof TokenUsageOverviewBucket['axes'];

const sumAxis = (
  buckets: readonly TokenUsageOverviewBucket[],
  axis: UsageAxis,
  series: boolean,
  keyNames?: ReadonlyMap<string, string>,
): DisplayUsageRecord[] => {
  const rows = new Map<string, DisplayUsageRecord>();
  for (const bucket of buckets) {
    const period = series ? bucket.bucket : 'all';
    for (const row of bucket.axes[axis]) {
      const id = JSON.stringify([period, row.group]);
      let aggregate = rows.get(id);
      if (aggregate === undefined) {
        aggregate = { bucket: period, group: row.group, requests: 0, metrics: {}, cost: null };
        rows.set(id, aggregate);
      }
      aggregate.requests += row.requests;
      if (!Number.isSafeInteger(aggregate.requests)) throw new RangeError('Usage overview requests exceed the safe integer range');
      for (const { metric, quantity } of row.metrics) {
        aggregate.metrics[metric] = addDecimalStrings(aggregate.metrics[metric] ?? '0', quantity);
      }
      if (row.cost !== null) aggregate.cost = addDecimalStrings(aggregate.cost ?? '0', row.cost);
    }
  }
  return [...rows.values()].sort((left, right) => left.bucket.localeCompare(right.bucket) || (
    axis === 'keyId' && keyNames !== undefined
      ? compareApiKeysByName(
          { id: left.group, name: keyNames.get(left.group) ?? left.group },
          { id: right.group, name: keyNames.get(right.group) ?? right.group },
        )
      : left.group.localeCompare(right.group)
  ));
};

const union = (values: readonly string[]): string[] => [...new Set(values)].sort();

export const usageOverviewForDisplay = (data: TokenUsageOverviewResponse, groupBy: UsageGroupBy): UsageOverviewResponse => {
  const { buckets } = data;
  const keys = sortApiKeysByName(data.keys);
  const keyNames = new Map(keys.map(key => [key.id, key.name]));
  const dimensionValues = {
    keyIds: sortApiKeyIdsByName([...new Set(buckets.flatMap(bucket => bucket.dimensionValues.keyIds))], keyNames),
    userIds: [...new Set(buckets.flatMap(bucket => bucket.dimensionValues.userIds))].sort((left, right) => left - right),
    models: union(buckets.flatMap(bucket => bucket.dimensionValues.models)),
    upstreams: union(buckets.flatMap(bucket => bucket.dimensionValues.upstreams)),
  };
  const userIds = new Set([...data.metadataVisibility.userIds, ...dimensionValues.userIds]);
  const upstreamIds = new Set([...data.metadataVisibility.upstreamIds, ...dimensionValues.upstreams.map(usageUpstreamFromDimensionValue)]);
  const users = data.users.filter(user => userIds.has(user.id)).sort((left, right) => left.id - right.id);
  return {
    series: sumAxis(buckets, groupBy, true, keyNames),
    axes: {
      none: sumAxis(buckets, 'none', false),
      keyId: sumAxis(buckets, 'keyId', false, keyNames),
      userId: sumAxis(buckets, 'userId', false),
      model: sumAxis(buckets, 'model', false),
      upstream: sumAxis(buckets, 'upstream', false),
    },
    dimensionValues,
    users,
    auditableUserIds: users.map(user => user.id),
    upstreams: data.upstreams.filter(upstream => upstreamIds.has(upstream.id)).sort((left, right) => left.id.localeCompare(right.id)),
    keys,
  };
};
