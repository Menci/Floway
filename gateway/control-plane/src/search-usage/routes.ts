import type { TypedResponse } from 'hono';

import type { webSearchUsageQuery } from '../schemas.ts';
import { runRecordUsageEndpoint } from '../shared/monitoring-overview.ts';
import {
  type DisplayWebSearchUsageByKeyRecord,
  type DisplayWebSearchUsageByUserRecord,
  isWebSearchBackendName,
  type SearchUsageByKeyResponse,
  type SearchUsageByUserResponse,
  WEB_SEARCH_BACKEND_NAMES,
  type WebSearchBackendName,
  type WebSearchUsageRecord,
} from '@floway-dev/gateway-contracts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { CtxWithQuery } from '@floway-dev/gateway-runtime';

const aggregateWebSearchUsage = <Owner extends { keyId: string } | { userId: number }>(
  records: readonly WebSearchUsageRecord[],
  ownerFor: (record: WebSearchUsageRecord) => { id: string | number; fields: Owner },
  compareOwner: (left: Owner, right: Owner) => number,
): Array<{ backend: WebSearchBackendName; hour: string; requests: number } & Owner> => {
  const grouped = new Map<string, { backend: WebSearchBackendName; hour: string; requests: number } & Owner>();
  for (const r of records) {
    const owner = ownerFor(r);
    const key = JSON.stringify([r.backend, owner.id, r.hour]);
    const existing = grouped.get(key);
    if (existing) existing.requests += r.requests;
    else grouped.set(key, { ...owner.fields, backend: r.backend, hour: r.hour, requests: r.requests });
  }
  return [...grouped.values()].sort((a, b) => a.hour.localeCompare(b.hour) || compareOwner(a, b) || a.backend.localeCompare(b.backend));
};

type SearchUsageResponse =
  | TypedResponse<{ error: string }, 400 | 404, 'json'>
  | TypedResponse<DisplayWebSearchUsageByUserRecord[], 200, 'json'>
  | TypedResponse<SearchUsageByUserResponse, 200, 'json'>
  | TypedResponse<DisplayWebSearchUsageByKeyRecord[], 200, 'json'>
  | TypedResponse<SearchUsageByKeyResponse, 200, 'json'>;

export const webSearchUsage = async (c: CtxWithQuery<typeof webSearchUsageQuery>): Promise<Response & SearchUsageResponse> =>
  await runRecordUsageEndpoint(c, {
    label: 'search usage',
    validateQuery: ({ backend }) => backend !== undefined && !isWebSearchBackendName(backend)
      ? `backend must be one of ${WEB_SEARCH_BACKEND_NAMES.map(name => `'${name}'`).join(', ')}`
      : null,
    loadAll: (start, end, { backend }) => getRepo().webSearchUsage.query({ backend: backend as WebSearchBackendName | undefined, start, end }),
    loadByKeys: async (keyIds, explicitKeyId, start, end, { backend }) => {
      const rows = await getRepo().webSearchUsage.query({ backend: backend as WebSearchBackendName | undefined, keyId: explicitKeyId, start, end });
      if (explicitKeyId !== undefined) return rows;
      const owned = new Set(keyIds);
      return rows.filter(r => owned.has(r.keyId));
    },
    upstreamForVisibility: () => null,
    aggregateByUser: (records, keyToUser) => aggregateWebSearchUsage(
      records,
      r => {
        const userId = keyToUser.get(r.keyId) ?? 0;
        return { id: userId, fields: { userId } };
      },
      (a, b) => a.userId - b.userId,
    ),
    aggregateByKey: records => aggregateWebSearchUsage(
      records,
      r => ({ id: r.keyId, fields: { keyId: r.keyId } }),
      (a, b) => a.keyId.localeCompare(b.keyId),
    ),
  }) as Response & SearchUsageResponse;
