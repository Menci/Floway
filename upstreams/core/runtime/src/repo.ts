import {
  normalizeUpstreamMetricIdentity,
  UpstreamGoneError,
  type UpstreamMetricLabels,
  type UpstreamRecord,
} from '@floway-dev/upstream-shared';

export { UpstreamGoneError };

// Slim upstream-state surface for upstreams that own runtime state (e.g.
// ChatGPT OAuth rotated tokens). Reached from the data plane as a request runs and
// from operator-triggered control-plane actions alike, so every write goes
// through the same read-modify-CAS. Structurally compatible with the full
// UpstreamRepo in gateway/repo.
//
// `saveState` takes the change as a function rather than a finished document
// because the write is retried: a caller that computed its document from an
// earlier read would, on losing the race, either overwrite the winner's fields
// or have to re-derive the change itself. The mutator is re-run against
// whatever state won, so both writers' changes survive. It must therefore be
// pure, and returning the state unchanged skips the write. The version is
// read atomically with state and participates in the CAS, so a caller can
// reject observations produced by a configuration that has since changed.
export interface UpstreamStateRepo {
  getById(id: string): Promise<(UpstreamRecord & { version: number }) | null>;
  saveState(id: string, mutate: (current: unknown, version: number) => unknown): Promise<void>;
}

export interface UpstreamRuntimeRepo {
  recordUpstreamMetric(upstreamId: string, name: string, labels: UpstreamMetricLabels, value: number, timestamp: number): Promise<void>;
  upstreams: UpstreamStateRepo;
}

export interface UpstreamRuntimeRepoSource {
  readonly upstreams: UpstreamStateRepo;
  readonly upstreamMetrics: {
    record(record: {
      upstreamId: string;
      name: string;
      labels: UpstreamMetricLabels;
      value: number;
      timestamp: number;
    }): Promise<void>;
  };
}

export const createUpstreamRuntimeRepo = (source: UpstreamRuntimeRepoSource): UpstreamRuntimeRepo => ({
  upstreams: source.upstreams,
  recordUpstreamMetric: async (upstreamId, name, labels, value, timestamp) => {
    if (!Number.isFinite(value) || !Number.isSafeInteger(timestamp) || timestamp < 0) {
      throw new TypeError('Invalid upstream metric observation');
    }
    const normalized = normalizeUpstreamMetricIdentity(name, labels);
    await source.upstreamMetrics.record({
      upstreamId,
      name: normalized.name,
      labels: normalized.labels,
      value,
      timestamp,
    });
  },
});
