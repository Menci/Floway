import type { Repo } from './types.ts';
import { createUpstreamMetricsRecorder } from './upstream-metrics-recorder.ts';
import { initDumpUpstreamLookup } from '@floway-dev/gateway-dump';
import type { UpstreamRuntimeRepo } from '@floway-dev/upstream';

let _repo: Repo | null = null;

export function initRepo(repo: Repo): void {
  _repo = repo;
  initDumpUpstreamLookup(repo);
}

export function getRepo(): Repo {
  if (!_repo) throw new Error('Repo not initialized — call initRepo() first');
  return _repo;
}

export const createUpstreamRuntimeRepo = (repo: Repo): UpstreamRuntimeRepo => ({
  upstreams: repo.upstreams,
  recordUpstreamMetric: createUpstreamMetricsRecorder(repo),
});

export * from './disabled-public-models.ts';
export { FileDumpStore } from './dump-store.ts';
export * from './flag-overrides.ts';
export * from './group-names.ts';
export { migrationsDir } from './migrations-dir.ts';
export * from './model-alias-codecs.ts';
export * from './models-cache-contract.ts';
export * from './models-refresh-backoff.ts';
export * from './openai-responses-clone.ts';
export * from './openai-responses-hash.ts';
export * from './openai-responses-payload.ts';
export * from './openai-responses-retention.ts';
export * from './openai-responses-snapshot-codec.ts';
export * from './proxy-fallback-list.ts';
export * from './seed-admin.ts';
export * from './session-tokens.ts';
export * from './spilled-files-policy.ts';
export { SqlRepo } from './sql.ts';
export * from './stored-json.ts';
export * from './telemetry-bucket-sql.ts';
export * from './types.ts';
export * from './upstream-codecs.ts';
export * from './upstream-json.ts';
export { createUpstreamMetricsRecorder } from './upstream-metrics-recorder.ts';
export * from './upstream-parse.ts';
export * from './usage-metrics.ts';
