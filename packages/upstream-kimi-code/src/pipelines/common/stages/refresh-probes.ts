import type { KimiCodeService } from '../../../probe.ts';
import { kimiCodeCommonFacts } from '../facts.ts';
import { kimiCodeConfig } from '../lib/request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

export const createRefreshProbesStage = (service: KimiCodeService) => kimiCodeCommonFacts.defineStage({
  name: 'kimi-code.refresh-probes',
  through: {
    request: {
      needs: { upstream: required<UpstreamSnapshot>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { http: required<HttpResponseFact | null>() },
      provides: {},
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.http === null) return answer;
    const { upstream } = facts;
    const config = kimiCodeConfig(upstream);
    // Permission and quota failures warrant a fresh usage read.
    // https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
    const forceUsage = answer.http.status === 403 || answer.http.status === 429;
    scope.detach(async ({ services, log }) => {
      try {
        const fetcher = await services.fetcher(upstream);
        await service.refreshProbes(upstream.id, config, fetcher, forceUsage);
      } catch (error) {
        log.withError(error).warn(`Kimi Code probe refresh failed for ${upstream.id}`);
        throw error;
      }
    });
    return answer;
  },
});
