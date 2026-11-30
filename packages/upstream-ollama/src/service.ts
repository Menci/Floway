import { isOllamaAccountProbeDue, refreshOllamaAccount } from './account-probe.ts';
import { assertOllamaUpstreamRecord, type OllamaUpstreamConfig } from './config.ts';
import { readOllamaUpstreamState, type OllamaUpstreamState } from './state.ts';
import { isOllamaUsageEnabled, isOllamaUsageProbeDue, refreshOllamaUsageProbe } from './usage-probe.ts';
import type { Fetcher, UpstreamRuntimeRepo } from '@floway-dev/upstream';

export interface OllamaProbeTarget {
  readonly id: string;
  readonly config: Readonly<OllamaUpstreamConfig>;
}

export interface OllamaActiveUsageService {
  refreshUsage(upstream: OllamaProbeTarget, getFetcher: () => Promise<Fetcher>): Promise<void>;
  refreshAccount(upstream: OllamaProbeTarget, getFetcher: () => Promise<Fetcher>): Promise<void>;
}

export const createOllamaActiveUsageService = (
  resolveRepo: () => UpstreamRuntimeRepo,
): OllamaActiveUsageService => {
  const active = new Set<string>();
  const refresh = async (
    { id, config }: OllamaProbeTarget,
    getFetcher: () => Promise<Fetcher>,
    probe: 'usage' | 'account',
    isDue: (state: OllamaUpstreamState, now: number) => boolean,
    run: typeof refreshOllamaUsageProbe | typeof refreshOllamaAccount,
  ): Promise<void> => {
    if (!isOllamaUsageEnabled(config)) return;
    const repo = resolveRepo();
    const row = await repo.upstreams.getById(id);
    if (row === null) return;
    const { config: current, state } = assertOllamaUpstreamRecord(row);
    if (!isOllamaUsageEnabled(current) || current.baseUrl !== config.baseUrl || current.apiKey !== config.apiKey) return;
    if (!isDue(readOllamaUpstreamState(state), Date.now())) return;
    const key = JSON.stringify([id, row.version, probe]);
    if (active.has(key)) return;
    active.add(key);
    try {
      const fetcher = await getFetcher();
      await run(id, current, fetcher, { repo, version: row.version });
    } finally {
      active.delete(key);
    }
  };
  return {
    refreshUsage: (upstream, getFetcher) => refresh(upstream, getFetcher, 'usage', isOllamaUsageProbeDue, refreshOllamaUsageProbe),
    refreshAccount: (upstream, getFetcher) => refresh(upstream, getFetcher, 'account', isOllamaAccountProbeDue, refreshOllamaAccount),
  };
};
