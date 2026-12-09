// Ollama account usage history and current cloud balance use separate APIs.
// GET /api/usage reports activity; GET /api/balance reports remaining quota.
// https://github.com/ollama/ollama/blob/eab97e9f92b9a25c2d52d2cc6c1b1c99bd9fae21/docs/api/cloud-usage.mdx
// https://github.com/ollama/ollama/blob/eab97e9f92b9a25c2d52d2cc6c1b1c99bd9fae21/docs/api/balance.mdx

import { readOllamaAccountUsage } from './account-usage.ts';
import { assertOllamaUpstreamRecord, type OllamaUpstreamConfig } from './config.ts';
import { ollamaFetchUsage, ollamaFetchBalance } from './fetch.ts';
import { type OllamaUsageObservation, type OllamaUpstreamState, readOllamaUpstreamState } from './state.ts';
import { ollamaMetrics } from './upstream-metrics.ts';
import type { Fetcher } from '@floway-dev/http';
import { recordUpstreamMetrics, runScheduledUsageRefresh, type UpstreamRecord, type UpstreamRuntimeRepo, type UpstreamScheduledOptions } from '@floway-dev/upstream';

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
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`Ollama ${path} returned a non-object body (${response.status})`);
  return parsed as Record<string, unknown>;
};

const resolvePersistVersion = async (
  upstreamId: string,
  config: OllamaUpstreamConfig,
  repo: UpstreamRuntimeRepo,
  expectedVersion?: number,
): Promise<number | null> => {
  if (upstreamId === '') return null;
  if (expectedVersion !== undefined) return expectedVersion;
  const saved = await repo.upstreams.getById(upstreamId);
  if (saved === null) return null;
  const savedConfig = assertOllamaUpstreamRecord(saved).config;
  return savedConfig.baseUrl === config.baseUrl
    && savedConfig.apiKey === config.apiKey
    && savedConfig.cloudUsage === config.cloudUsage
    ? saved.version
    : null;
};

// A single outcome commits both upstream bodies. Failed reads retain the last
// successful pair, and older attempts or reconfigured versions cannot replace
// newer state.
const persistUsageReading = async (
  repo: UpstreamRuntimeRepo,
  upstreamId: string,
  version: number,
  attemptedAt: number,
  observation: OllamaUsageObservation | null,
  error: string | null,
): Promise<void> => {
  let accepted = false;
  await repo.upstreams.saveState(upstreamId, (current, currentVersion) => {
    accepted = false;
    if (currentVersion !== version) return current;
    const state = readOllamaUpstreamState(current);
    if (state.usageProbe && state.usageProbe.attemptedAt > attemptedAt) return current;
    accepted = true;
    return { ...state, usageProbe: { attemptedAt, observation: observation ?? state.usageProbe?.observation ?? null, error } } satisfies OllamaUpstreamState;
  });
  if (accepted && observation !== null) await recordUpstreamMetrics(repo, upstreamId, ollamaMetrics(observation.data), observation.fetchedAt);
};

export const refreshOllamaUsageProbe = async (
  upstreamId: string,
  config: OllamaUpstreamConfig,
  fetcher: Fetcher,
  repo: UpstreamRuntimeRepo,
  expectedVersion?: number,
): Promise<OllamaUsageObservation> => {
  const attemptedAt = Date.now();
  const version = await resolvePersistVersion(upstreamId, config, repo, expectedVersion);
  let observation: OllamaUsageObservation;
  try {
    const init = { method: 'GET', headers: new Headers({ accept: 'application/json' }) };
    const [usage, balance] = await Promise.all([
      ollamaFetchUsage(config, init, fetcher).then(response => readOllamaObservation(response, '/api/usage')),
      ollamaFetchBalance(config, init, fetcher).then(response => readOllamaObservation(response, '/api/balance')),
    ]);
    const data = { usage, balance };
    readOllamaAccountUsage(data);
    observation = { fetchedAt: Date.now(), data };
  } catch (error) {
    if (version !== null) {
      try {
        await persistUsageReading(repo, upstreamId, version, attemptedAt, null, error instanceof Error ? error.message : String(error));
      } catch (persistenceError) {
        throw new AggregateError([error, persistenceError], 'Ollama usage refresh and outcome persistence failed');
      }
    }
    throw error;
  }
  if (version !== null) await persistUsageReading(repo, upstreamId, version, attemptedAt, observation, null);
  return observation;
};

export const isOllamaUsageProbeDue = (state: OllamaUpstreamState, now: number): boolean => {
  const probe = state.usageProbe;
  return probe === null || now - probe.attemptedAt >= OLLAMA_USAGE_PROBE_MIN_INTERVAL_MS;
};

export const runOllamaScheduledTask = async (record: UpstreamRecord, options: UpstreamScheduledOptions): Promise<void> => {
  const { config } = assertOllamaUpstreamRecord(record);
  if (!isOllamaUsageEnabled(config)) return;
  const state = readOllamaUpstreamState(record.state);
  await runScheduledUsageRefresh(record, options, state.usageProbe?.observation?.fetchedAt ?? null, async (fetcher, repo) => {
    await refreshOllamaUsageProbe(record.id, config, fetcher, repo);
  });
};
