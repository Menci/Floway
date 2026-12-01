import type { Repo } from './types.ts';
import { createUpstreamMetricsRecorder } from '../upstream-metrics/recorder.ts';
import type { UpstreamRuntimeRepo } from '@floway-dev/upstream';

let _repo: Repo | null = null;

export function initRepo(repo: Repo): void {
  _repo = repo;
}

export function getRepo(): Repo {
  if (!_repo) throw new Error('Repo not initialized — call initRepo() first');
  return _repo;
}

export const createUpstreamRuntimeRepo = (repo: Repo): UpstreamRuntimeRepo => ({
  upstreams: repo.upstreams,
  recordUpstreamMetric: createUpstreamMetricsRecorder(repo),
});
