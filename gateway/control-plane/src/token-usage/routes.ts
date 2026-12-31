import type { TypedResponse } from 'hono';

import type { tokenUsageQuery } from '../schemas.ts';
import { runRecordUsageEndpoint } from '../shared/monitoring-overview.ts';
import { aggregateUsageByUserForDisplay, aggregateUsageForDisplay } from './aggregate.ts';
import type { DisplayUsageByUserRecord, DisplayUsageRecord, TokenUsageByKeyResponse, TokenUsageByUserResponse } from '@floway-dev/gateway-contracts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { CtxWithQuery } from '@floway-dev/gateway-runtime';

type TokenUsageResponse =
  | TypedResponse<{ error: string }, 400 | 404, 'json'>
  | TypedResponse<DisplayUsageByUserRecord[], 200, 'json'>
  | TypedResponse<TokenUsageByUserResponse, 200, 'json'>
  | TypedResponse<Array<DisplayUsageRecord & { keyName: string; keyCreatedAt: string }>, 200, 'json'>
  | TypedResponse<TokenUsageByKeyResponse, 200, 'json'>;

export const tokenUsage = async (c: CtxWithQuery<typeof tokenUsageQuery>): Promise<Response & TokenUsageResponse> =>
  await runRecordUsageEndpoint(c, {
    label: 'usage',
    loadAll: (start, end) => getRepo().usage.query({ start, end }),
    loadByKeys: (keyIds, _explicitKeyId, start, end) => getRepo().usage.query({ keyIds, start, end }),
    upstreamForVisibility: record => record.upstream,
    aggregateByUser: aggregateUsageByUserForDisplay,
    aggregateByKey: aggregateUsageForDisplay,
    attachKeyMetadataAlways: true,
  }) as Response & TokenUsageResponse;
