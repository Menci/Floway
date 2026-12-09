import { isOllamaAccountProbeDue, refreshOllamaAccount } from '../../account-probe.ts';
import type { OllamaUpstreamConfig } from '../../config.ts';
import { readOllamaUpstreamState } from '../../state.ts';
import { isOllamaUsageEnabled, isOllamaUsageProbeDue, refreshOllamaUsageProbe } from '../../usage-probe.ts';
import { parseOllamaConfigFromSnapshot } from '../lib/config.ts';
import {
  defineStep,
  required,
  service,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const shouldArmOllamaProbes = (
  head: Result<HttpResponseHead, HttpTransportFailure>,
): boolean =>
  head.ok && ((head.value.status >= 200 && head.value.status < 300) || head.value.status === 429);

// Billable cloud inference schedules a detached usage/balance refresh (1m debounce)
// and account identity probe (24h debounce + 60s in-memory failure cooldown)
// through the raw proxy-routed fetcher so probes stay isolated from request
// HTTP captures and TTFT timing, fenced by `upstream.version`.
const armOllamaProbes = (
  upstream: UpstreamSnapshot,
  config: OllamaUpstreamConfig,
  scope: Pick<StageScope<UpstreamServices>, 'detach'>,
): void => {
  if (!isOllamaUsageEnabled(config) || upstream.id === '') return;
  scope.detach(async (services, log) => {
    const row = await services.repo.upstreams.getById(upstream.id);
    if (row === null || row.version !== upstream.version) return;
    const state = readOllamaUpstreamState(row.state);
    const now = Date.now();
    const fetcher = services.http.fetcher(upstream);
    const tasks: Promise<void>[] = [];

    if (isOllamaUsageProbeDue(state, now)) {
      tasks.push(
        refreshOllamaUsageProbe(upstream.id, config, fetcher, services.repo, upstream.version)
          .then(() => undefined)
          .catch((error: unknown) => {
            log.warn(`Failed to refresh Ollama usage for ${upstream.id}`, { error });
          }),
      );
    }
    if (isOllamaAccountProbeDue(state, now, upstream)) {
      tasks.push(
        refreshOllamaAccount(upstream.id, config, fetcher, services.repo, upstream.version)
          .then(() => undefined)
          .catch((error: unknown) => {
            log.warn(`Failed to refresh Ollama account for ${upstream.id}`, { error });
          }),
      );
    }
    if (tasks.length > 0) await Promise.all(tasks);
  });
};

export const ollamaArmProbesStage = defineStep({
  name: 'ollama:arm-probes',
  services: service<UpstreamServices>(),
  request: {
    needs: { upstream: required<UpstreamSnapshot>() },
  },
  response: {
    needs: { 'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>() },
  },
  execute: async (req, scope) => {
    const config = parseOllamaConfigFromSnapshot(req.upstream);
    const res = await scope.next(req);
    if (shouldArmOllamaProbes(res['outbound.http.head'])) {
      armOllamaProbes(req.upstream, config, scope);
    }
    return res;
  },
});
