import { isOllamaAccountProbeDue, refreshOllamaAccount } from '../../../account-probe.ts';
import { parseOllamaUpstreamConfig, type OllamaUpstreamConfig } from '../../../config.ts';
import { readOllamaUpstreamState } from '../../../state.ts';
import { isOllamaUsageEnabled, isOllamaUsageProbeDue, refreshOllamaUsageProbe } from '../../../usage-probe.ts';
import { required, type Logger } from '@floway-dev/pipeline';
import {
  upstreamBaseSpace,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const configFromSnapshot = (upstream: UpstreamSnapshot): OllamaUpstreamConfig => {
  if (upstream.kind !== 'ollama') throw new Error(`Expected ollama upstream record, got ${upstream.kind}`);
  return parseOllamaUpstreamConfig(upstream.config);
};

const runOllamaActiveProbes = async (
  upstream: UpstreamSnapshot,
  config: OllamaUpstreamConfig,
  services: UpstreamServices,
  log: Logger,
): Promise<void> => {
  const row = await services.repo.upstreams.getById(upstream.id);
  if (row === null) return;
  const state = readOllamaUpstreamState(row.state);
  const now = Date.now();
  const tasks: Promise<void>[] = [];
  const fetcher = services.fetcher(upstream);

  if (isOllamaUsageProbeDue(state, now)) {
    tasks.push(
      refreshOllamaUsageProbe(upstream.id, config, fetcher, services.repo)
        .then(() => undefined)
        .catch((error: unknown) => {
          log.warn(`Failed to refresh Ollama usage for ${upstream.id}`, { error });
        }),
    );
  }
  if (isOllamaAccountProbeDue(state, now)) {
    tasks.push(
      refreshOllamaAccount(upstream.id, config, fetcher, services.repo)
        .then(() => undefined)
        .catch((error: unknown) => {
          log.warn(`Failed to refresh Ollama account for ${upstream.id}`, { error });
        }),
    );
  }
  if (tasks.length > 0) await Promise.all(tasks);
};

// Cloud inference arms a paired usage/balance refresh (1m debounce) and account
// identity probe (24h debounce) via detached work once an HTTP response lands —
// including rate-limited responses so balances explaining the refusal surface.
export const armOllamaProbesStage = upstreamBaseSpace.stage.step({
  name: 'ollama:arm-probes',
  request: {
    needs: { upstream: required },
  },
  response: {
    needs: { 'http.head': required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res['http.head'] !== null) {
      const config = configFromSnapshot(req.upstream);
      if (isOllamaUsageEnabled(config)) {
        const upstream = req.upstream;
        scope.detach(async (services, log) => {
          await runOllamaActiveProbes(upstream, config, services, log);
        });
      }
    }
    return res;
  },
});
