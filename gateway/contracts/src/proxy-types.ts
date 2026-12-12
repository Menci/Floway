import type { UpstreamRecord } from '@floway-dev/upstream-shared';

export interface SerializedProxyRecord {
  id: string;
  name: string;
  url: string;
  created_at: string;
  updated_at: string;
  dial_timeout_seconds: number | null;
}

export interface SerializedBackoffRow {
  proxy_id: string;
  upstream_id: string;
  upstream: Pick<UpstreamRecord, 'id' | 'name' | 'kind' | 'hue'>;
  fail_count: number;
  expires_at: number;
  last_error: string | null;
  last_error_at: number | null;
}
