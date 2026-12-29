import type { InferRequestType, InferResponseType } from 'hono/client';

import { api, callApi } from '../../api/client';
import { ensureUpstreamKindsResolved } from '../../upstreams';

const rules = api.api['user-quotas'];
const resetOptions = api.api['user-quota-reset-options'][':id'];

export type QuotaPageData = InferResponseType<typeof rules.$get, 200>;
export type Quota = QuotaPageData['quotas'][number];
export type QuotaOptions = NonNullable<QuotaPageData['options']>;
export type ResetOption = InferResponseType<typeof resetOptions.$get, 200>['metrics'][number];
export type QuotaPolicy = InferRequestType<typeof rules[':id']['$put']>['json'];
export type QuotaResetKind = QuotaPolicy['reset']['kind'];

export const loadQuotas = async (signal?: AbortSignal) => {
  const result = await callApi(() => rules.$get(undefined, { init: { signal: signal ?? null } }));
  if (!signal?.aborted && result.data) {
    await ensureUpstreamKindsResolved(result.data.quotas.flatMap(({ resetDisplay }) => resetDisplay ? [resetDisplay.kind] : []));
  }
  return result;
};

export const loadResetOptions = async (id: string, signal: AbortSignal) => {
  const result = await callApi(() => resetOptions.$get({ param: { id } }, { init: { signal } }));
  if (!signal.aborted && result.data) {
    await ensureUpstreamKindsResolved(result.data.metrics.map(({ display }) => display.kind));
  }
  return result;
};

export const saveQuota = (quota: Quota | null, userId: number, upstreamId: string | null, json: QuotaPolicy) =>
  quota === null
    ? callApi(() => rules.$post({ json: { ...json, userId, upstreamId } }))
    : callApi(() => rules[':id'].$put({ param: { id: quota.id }, json }));

export const changeQuota = (quota: Quota, action: 'reset' | 'delete') => {
  const param = { id: quota.id };
  return action === 'reset'
    ? callApi(() => rules[':id'].reset.$post({ param }))
    : callApi(() => rules[':id'].$delete({ param }));
};
