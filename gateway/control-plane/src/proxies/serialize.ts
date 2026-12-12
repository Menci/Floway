// Wire-format projection for proxies and their backoff state. Proxy URLs are
// returned verbatim — the URI itself carries the secret material (password /
// shadowsocks key) that callers need to round-trip when re-editing a row.
// Backoffs carry current upstream identity so operator surfaces never have to
// present a storage id or join a separately fetched catalog snapshot.

import type { SerializedBackoffRow, SerializedProxyRecord } from '@floway-dev/gateway-contracts';
import type { BackoffRow, ProxyRecord } from '@floway-dev/gateway-repo';
import type { UpstreamRecord } from '@floway-dev/upstream';

export type { SerializedBackoffRow, SerializedProxyRecord };

export const proxyRecordToJson = (record: ProxyRecord): SerializedProxyRecord => ({
  id: record.id,
  name: record.name,
  url: record.url,
  created_at: record.createdAt,
  updated_at: record.updatedAt,
  dial_timeout_seconds: record.dialTimeoutSeconds,
});

export const backoffRowToJson = (
  row: BackoffRow,
  upstream: Pick<UpstreamRecord, 'id' | 'name' | 'kind' | 'hue'>,
): SerializedBackoffRow => ({
  proxy_id: row.proxyId,
  upstream_id: row.upstreamId,
  upstream: {
    id: upstream.id,
    name: upstream.name,
    kind: upstream.kind,
    hue: upstream.hue,
  },
  fail_count: row.failCount,
  expires_at: row.expiresAt,
  last_error: row.lastError,
  last_error_at: row.lastErrorAt,
});

export const backoffRowsToJson = (
  rows: readonly BackoffRow[],
  upstreams: readonly Pick<UpstreamRecord, 'id' | 'name' | 'kind' | 'hue'>[],
): SerializedBackoffRow[] => {
  const upstreamById = new Map(upstreams.map(upstream => [upstream.id, upstream]));
  return rows.map(row => {
    const upstream = upstreamById.get(row.upstreamId);
    if (upstream === undefined) throw new Error(`Proxy backoff references missing upstream ${row.upstreamId}`);
    return backoffRowToJson(row, upstream);
  });
};
