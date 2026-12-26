import type { InferResponseType } from 'hono/client';

import { abortOptions, api, callApi, type ApiResult } from './client';

/** The upstreams the user may edit and the models each of them has. */
export type TrialUpstream = InferResponseType<typeof api.api.upstreams['trial-models']['$get'], 200>[number];

export type TrialModel = TrialUpstream['models'][number];

/** How a model did. `status` is null when the upstream did not respond. */
export type Trial = InferResponseType<typeof api.api.upstreams[':id']['trial']['$post'], 200>;

export const listTrialModels = (signal?: AbortSignal): Promise<ApiResult<TrialUpstream[]>> =>
  callApi(() => api.api.upstreams['trial-models'].$get(undefined, abortOptions(signal)));

export const tryModel = (upstreamId: string, model: Pick<TrialModel, 'id' | 'kind'>, signal?: AbortSignal): Promise<ApiResult<Trial>> =>
  callApi(() => api.api.upstreams[':id'].trial.$post(
    { param: { id: upstreamId }, json: { model: model.id, kind: model.kind } },
    abortOptions(signal),
  ));
