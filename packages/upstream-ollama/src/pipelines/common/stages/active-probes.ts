import { isOllamaAccountProbeDue, refreshOllamaAccount } from '../../../account-probe.ts';
import { assertOllamaUpstreamRecord, type OllamaUpstreamConfig } from '../../../config.ts';
import { readOllamaUpstreamState } from '../../../state.ts';
import { isOllamaUsageEnabled, isOllamaUsageProbeDue, refreshOllamaUsageProbe } from '../../../usage-probe.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required, type ProducerScope } from '@floway-dev/pipeline';
import { upstreamBaseFacts, type UpstreamServices, type UpstreamSnapshot } from '@floway-dev/upstream';

const detachOllamaProbes = (
  upstream: UpstreamSnapshot,
  config: OllamaUpstreamConfig,
  scope: Pick<ProducerScope<UpstreamServices>, 'detach'>,
): void => {
  if (!isOllamaUsageEnabled(config)) return;
  scope.detach(async workerScope => {
    const row = await workerScope.services.repo.upstreams.getById(upstream.id);
    if (row === null) return;
    const state = readOllamaUpstreamState(row.state);
    const now = Date.now();
    const usageDue = isOllamaUsageProbeDue(state, now);
    const accountDue = isOllamaAccountProbeDue(state, now);
    if (!usageDue && !accountDue) return;
    const fetcher = await workerScope.services.fetcher(upstream, { purpose: 'auxiliary' });
    const tasks: Promise<unknown>[] = [];
    if (usageDue) tasks.push(refreshOllamaUsageProbe(upstream.id, config, fetcher, workerScope.services.repo));
    if (accountDue) tasks.push(refreshOllamaAccount(upstream.id, config, fetcher, workerScope.services.repo));
    const settled = await Promise.allSettled(tasks);
    const failures = settled.flatMap(result => (result.status === 'rejected' ? [result.reason as unknown] : []));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `Ollama background probes failed for ${upstream.id}`);
  });
};

// Cloud inference arms a paired usage/balance refresh plus daily account
// identity probe whenever an HTTP response arrives (including 429 refusals so
// the balance explaining the refusal updates in the dashboard).
export const ollamaActiveProbesStage = upstreamBaseFacts.defineStage({
  name: 'ollama-active-probes',
  through: {
    request: {
      needs: { upstream: required<UpstreamSnapshot>() },
    },
    response: {
      needs: { http: required<HttpResponseFact | null>() },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.http !== null) {
      const { config } = assertOllamaUpstreamRecord(facts.upstream);
      detachOllamaProbes(facts.upstream, config, scope);
    }
    return back;
  },
});
