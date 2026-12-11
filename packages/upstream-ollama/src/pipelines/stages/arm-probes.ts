import { isOllamaAccountProbeDue, refreshOllamaAccount } from '../../account-probe.ts';
import { parseOllamaConfigFromSnapshot, type OllamaUpstreamConfig } from '../../config.ts';
import { readOllamaUpstreamState } from '../../state.ts';
import { isOllamaUsageEnabled, isOllamaUsageProbeDue, refreshOllamaUsageProbe } from '../../usage-probe.ts';
import {
  defineStep,
  required,
  service,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import type {
  HttpTransportFailure,
  OutboundHttpFramedResponse,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const shouldArmOllamaProbes = (
  framed: Result<OutboundHttpFramedResponse, HttpTransportFailure>,
): boolean => {
  if (!framed.ok) return false;
  if (framed.value.kind === 'ok') return true;
  return framed.value.kind === 'error-body' && framed.value.head.status === 429;
};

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
    needs: {
      'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
    },
  },
  execute: async (req, scope) => {
    const config = parseOllamaConfigFromSnapshot(req.upstream);
    const res = await scope.next(req);
    if (shouldArmOllamaProbes(res['outbound.http.framed'])) {
      armOllamaProbes(req.upstream, config, scope);
    }
    return res;
  },
});
