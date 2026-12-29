import type { QuotaRecord, QuotaRevision, Repo } from '@floway-dev/gateway-repo';
import { compareDecimalStrings } from '@floway-dev/pricing';
import { upstreamRegistry, type UpstreamKind, type UpstreamMetricIdentity, type UpstreamRecord } from '@floway-dev/upstream';

export const metricDisplayResolverForKind = (kind: UpstreamKind) =>
  upstreamRegistry.find(kind)?.resolveUpstreamMetricDisplay;

export const readUpstreamMetricResetAt = (record: UpstreamRecord, metric: UpstreamMetricIdentity): number | null => {
  const reported = upstreamRegistry.find(record.kind)?.readUpstreamMetricResetAt?.(record, metric);
  const instant = typeof reported === 'string' ? Date.parse(reported) : NaN;
  return Number.isFinite(instant) ? instant : null;
};

export const quotaResetDisplay = (kind: UpstreamKind, metric: UpstreamMetricIdentity) => {
  const display = metricDisplayResolverForKind(kind)?.(metric, { quotaDisplay: 'remaining' });
  if (display?.resetAt === undefined) return null;
  const { name, labelKey, labelValues, windowSeconds, resetAt } = display;
  return { resetAt, label: { kind, name, labelKey, ...(labelValues === undefined ? {} : { labelValues }), windowSeconds } };
};

const naturalPeriod = (kind: 'day' | 'week' | 'month', now: number) => {
  const start = new Date(now);
  start.setUTCHours(0, 0, 0, 0);
  if (kind === 'week') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  if (kind === 'month') start.setUTCDate(1);
  const end = new Date(start);
  if (kind === 'month') end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + (kind === 'week' ? 7 : 1));
  return { startsAt: start.getTime(), renewsAt: end.getTime() };
};

export const currentQuota = async <T extends QuotaRecord>(repo: Repo, quota: T, now: number) => {
  const { reset } = quota;
  let alignedStart: number | undefined;
  let observedCycleStart = quota.observedCycleStart;
  let renewsAt: number | null = null;
  let resetAvailable = true;
  if (reset.kind === 'upstream') {
    const upstream = await repo.upstreams.getById(reset.upstreamId);
    const display = upstream === null ? null : quotaResetDisplay(upstream.kind, reset.metric);
    resetAvailable = display !== null && upstream?.enabled === true;
    if (display !== null && (observedCycleStart ?? -1) < now) {
      // Include observations through now, skipping the already committed refill.
      const [latest] = await repo.upstreamMetrics.resetStarts(
        reset.upstreamId, reset.metric, display.resetAt, now + 1, (observedCycleStart ?? -1) + 1, 1, 'desc',
      );
      observedCycleStart = latest ?? observedCycleStart;
    }
    alignedStart = observedCycleStart;
  } else if (reset.kind !== 'manual') {
    const period = naturalPeriod(reset.kind, now);
    alignedStart = period.startsAt;
    renewsAt = period.renewsAt;
  }
  const usage = alignedStart === undefined
    ? { spentUsd: quota.spentUsd, unpriced: quota.unpriced, partialHistory: false }
    : await repo.usage.queryQuotaUsage({ userId: quota.userId, upstreamId: quota.upstreamId, start: alignedStart, through: now });
  return {
    ...quota,
    ...usage,
    blocked: quota.enforce && compareDecimalStrings(usage.spentUsd, quota.hardLimitUsd ?? quota.limitUsd) >= 0,
    startsAt: alignedStart ?? quota.startsAt,
    observedCycleStart,
    renewsAt,
    resetAvailable,
    waitingForReset: reset.kind === 'upstream' && observedCycleStart === undefined,
  };
};

// Minute buckets retain only their latest gauge observation. Once a refill
// has opened a new period, a later observation in that minute cannot undo it.
export const readQuotaPeriod = async (repo: Repo, initial: QuotaRevision, now: number) => {
  let quota: QuotaRevision | null = initial;
  for (let attempt = 0; attempt < 100 && quota !== null; attempt++) {
    const current = await currentQuota(repo, quota, now);
    if (current.observedCycleStart === quota.observedCycleStart
      || await repo.userQuotas.replaceIfCurrent([{ ...quota, observedCycleStart: current.observedCycleStart }])) return current;
    quota = await repo.userQuotas.get(quota.id);
  }
  if (quota === null) return null;
  throw new Error('Floway: quota period could not be committed after 100 concurrent updates');
};

export const hasQuotaCapacity = async (repo: Repo, userId: number, upstreamId: string | null): Promise<boolean> => {
  const quotas = (await repo.userQuotas.list(userId, upstreamId)).filter(quota => quota.enforce);
  const now = Date.now();
  const effective = await Promise.all(quotas.map(quota => readQuotaPeriod(repo, quota, now)));
  return effective.every(quota => !quota?.blocked);
};
