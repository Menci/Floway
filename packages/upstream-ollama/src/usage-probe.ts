// Ollama account usage history and current cloud balance use separate APIs.
// GET /api/usage reports activity; GET /api/balance reports remaining quota.
// https://github.com/ollama/ollama/blob/eab97e9f92b9a25c2d52d2cc6c1b1c99bd9fae21/docs/api/cloud-usage.mdx
// https://github.com/ollama/ollama/blob/eab97e9f92b9a25c2d52d2cc6c1b1c99bd9fae21/docs/api/balance.mdx

import { readOllamaAccountUsage } from './account-usage.ts';
import { assertOllamaUpstreamRecord, type OllamaUpstreamConfig } from './config.ts';
import { ollamaFetchBalance, ollamaFetchUsage } from './fetch.ts';
import { type OllamaUsageObservation, type OllamaUpstreamState, readOllamaUpstreamState } from './state.ts';
import { ollamaMetrics } from './upstream-metrics.ts';
import { isJsonObject } from '@floway-dev/protocols/common';
import { type Fetcher, getUpstreamRuntimeRepo, normalizeUpstreamMetricIdentity, runScheduledUsageRefresh, type UpstreamRecord, type UpstreamRuntimeRepo, type UpstreamScheduledOptions } from '@floway-dev/upstream';

// Reading account usage takes two things the operator states: that this upstream
// is an Ollama Cloud account (`cloudUsage` — the endpoint belongs to
// ollama.com, and a base URL cannot settle it, since the cloud may be reached
// through the operator's own domain), and a key to authenticate with.
export const isOllamaUsageEnabled = (config: OllamaUpstreamConfig): boolean =>
  config.cloudUsage && config.apiKey !== undefined;

// Ollama recommends one-minute polling; request-triggered refreshes share
// that cadence.
// https://github.com/ollama/ollama/blob/eab97e9f92b9a25c2d52d2cc6c1b1c99bd9fae21/docs/api/cloud-usage.mdx
export const OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS = 60_000;

const readOllamaObservation = async (response: Response, path: string): Promise<Record<string, unknown>> => {
  const rawText = await response.text();
  if (!response.ok) throw new Error(`Ollama ${path} returned ${response.status}: ${rawText.trim().slice(0, 256)}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw new Error(`Ollama ${path} returned a non-JSON body (${response.status})`, { cause });
  }
  if (!isJsonObject(parsed)) throw new Error(`Ollama ${path} returned a non-object body (${response.status})`);
  return parsed;
};

// A single outcome commits both upstream bodies. Failed reads retain the last
// successful pair, and older attempts cannot replace a newer observation.
const persistUsageReading = async (
  upstreamId: string,
  attemptedAt: number,
  observation: OllamaUsageObservation | null,
  error: string | null,
  repo: UpstreamRuntimeRepo,
  expectedVersion?: number,
): Promise<void> => {
  let accepted = false;
  await repo.upstreams.saveState(upstreamId, (current, version) => {
    accepted = false;
    if (expectedVersion !== undefined && version !== expectedVersion) return current;
    const state = readOllamaUpstreamState(current);
    if (state.usageProbe && state.usageProbe.attemptedAt > attemptedAt) return current;
    accepted = true;
    return { ...state, usageProbe: { attemptedAt, observation: observation ?? state.usageProbe?.observation ?? null, error } } satisfies OllamaUpstreamState;
  });
  if (accepted && observation !== null) {
    await Promise.all(ollamaMetrics(observation.data).map(metric => {
      const { name, labels } = normalizeUpstreamMetricIdentity(metric.name, metric.labels);
      return repo.recordUpstreamMetric(upstreamId, name, labels, metric.value, observation.fetchedAt);
    }));
  }
};

export const refreshOllamaUsageProbe = async (
  upstreamId: string,
  config: OllamaUpstreamConfig,
  fetcher: Fetcher,
  persistence?: { repo: UpstreamRuntimeRepo; version?: number },
): Promise<OllamaUsageObservation> => {
  const attemptedAt = Date.now();
  let observation: OllamaUsageObservation;
  try {
    const init = { method: 'GET', headers: new Headers({ accept: 'application/json' }) };
    const [usage, balance] = await Promise.allSettled([
      ollamaFetchUsage(config, init, fetcher).then(response => readOllamaObservation(response, '/api/usage')),
      ollamaFetchBalance(config, init, fetcher).then(response => readOllamaObservation(response, '/api/balance')),
    ]);
    if (usage.status === 'rejected' && balance.status === 'rejected') {
      throw new AggregateError([usage.reason, balance.reason], 'Ollama usage and balance reads failed');
    }
    if (usage.status === 'rejected') throw usage.reason;
    if (balance.status === 'rejected') throw balance.reason;
    const data = { usage: usage.value, balance: balance.value };
    readOllamaAccountUsage(data);
    observation = { fetchedAt: Date.now(), data };
  } catch (error) {
    if (upstreamId !== '') {
      try {
        await persistUsageReading(
          upstreamId,
          attemptedAt,
          null,
          error instanceof Error ? error.message : String(error),
          persistence?.repo ?? getUpstreamRuntimeRepo(),
          persistence?.version,
        );
      } catch (persistenceError) {
        throw new AggregateError([error, persistenceError], 'Ollama usage refresh and outcome persistence failed');
      }
    }
    throw error;
  }
  if (upstreamId !== '') {
    await persistUsageReading(
      upstreamId,
      attemptedAt,
      observation,
      null,
      persistence?.repo ?? getUpstreamRuntimeRepo(),
      persistence?.version,
    );
  }
  return observation;
};

export const isOllamaUsageProbeDue = (state: OllamaUpstreamState, now: number): boolean => {
  const probe = state.usageProbe;
  return probe === null || now - probe.attemptedAt >= OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS;
};

export const runOllamaScheduledTask = async (
  record: UpstreamRecord,
  options: UpstreamScheduledOptions,
  resolveRepo: () => UpstreamRuntimeRepo = getUpstreamRuntimeRepo,
): Promise<void> => {
  const { config } = assertOllamaUpstreamRecord(record);
  if (!isOllamaUsageEnabled(config)) return;
  const state = readOllamaUpstreamState(record.state);
  await runScheduledUsageRefresh(record, options, state.usageProbe?.observation?.fetchedAt ?? null, async (fresh, fetcher) => {
    await refreshOllamaUsageProbe(fresh.id, config, fetcher, { repo: resolveRepo() });
  });
};
