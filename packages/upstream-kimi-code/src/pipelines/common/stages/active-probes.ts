import { assertKimiCodeUpstreamRecord, type KimiCodeUpstreamConfig } from '../../../config.ts';
import {
  KIMI_CODE_ACCOUNT_INTERVAL_MS,
  KIMI_CODE_USAGE_INTERVAL_MS,
  refreshKimiCodeAccountProbe,
  refreshKimiCodeUsageProbe,
} from '../../../probe.ts';
import { readKimiCodeUpstreamState } from '../../../state.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required, type ProducerScope } from '@floway-dev/pipeline';
import { upstreamBaseFacts, type UpstreamServices, type UpstreamSnapshot } from '@floway-dev/upstream';

const detachKimiCodeProbes = (
  upstream: UpstreamSnapshot,
  config: KimiCodeUpstreamConfig,
  scope: Pick<ProducerScope<UpstreamServices>, 'detach'>,
  forceUsage: boolean,
): void => {
  scope.detach(async workerScope => {
    const row = await workerScope.services.repo.upstreams.getById(upstream.id);
    if (row === null) return;
    const state = readKimiCodeUpstreamState(row.state);
    const now = Date.now();
    const usageDue = forceUsage || state.usageProbe === null || now - state.usageProbe.attemptedAt >= KIMI_CODE_USAGE_INTERVAL_MS;
    const accountDue = state.accountProbe === null || now - state.accountProbe.attemptedAt >= KIMI_CODE_ACCOUNT_INTERVAL_MS;
    if (!usageDue && !accountDue) return;
    const fetcher = await workerScope.services.fetcher(upstream, { purpose: 'auxiliary' });
    const tasks: Promise<unknown>[] = [];
    if (usageDue) tasks.push(refreshKimiCodeUsageProbe(upstream.id, config, fetcher, workerScope.services.repo));
    if (accountDue) tasks.push(refreshKimiCodeAccountProbe(upstream.id, config, fetcher, workerScope.services.repo));
    const settled = await Promise.allSettled(tasks);
    const failures = settled.flatMap(result => (result.status === 'rejected' ? [result.reason as unknown] : []));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `Kimi Code background probes failed for ${upstream.id}`);
  });
};

// Quota exhaustion (429) and plan restrictions (403) force a current usage read.
// https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
export const kimiCodeActiveProbesStage = upstreamBaseFacts.defineStage({
  name: 'kimi-code-active-probes',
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
      const { config } = assertKimiCodeUpstreamRecord(facts.upstream);
      const forceUsage = back.http.status === 429 || back.http.status === 403;
      detachKimiCodeProbes(facts.upstream, config, scope, forceUsage);
    }
    return back;
  },
});
