import type { OllamaActiveUsageService } from '../../../service.ts';
import { isOllamaUsageEnabled } from '../../../usage-probe.ts';
import { ollamaTarget } from '../lib/request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { defineFacts, required } from '@floway-dev/pipeline';
import type { UpstreamServices, UpstreamSnapshot } from '@floway-dev/upstream';

const { defineStage } = defineFacts<
  { upstream: UpstreamSnapshot },
  { http: HttpResponseFact | null },
  UpstreamServices
>();

const PROBES = [
  ['usage', 'refreshUsage'],
  ['account', 'refreshAccount'],
] as const;

export const createRefreshProbes = (activeUsage: OllamaActiveUsageService) => defineStage({
  name: 'ollama.refresh-probes',
  through: {
    request: { needs: { upstream: required<UpstreamSnapshot>() }, provides: {}, consumes: [] },
    response: { needs: { http: required<HttpResponseFact | null>() }, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.http === null) return answer;
    const target = ollamaTarget(facts.upstream);
    if (!isOllamaUsageEnabled(target.config)) return answer;
    for (const [probe, method] of PROBES) {
      scope.detach(async ({ services, log }) => {
        try {
          await activeUsage[method](target, () => services.fetcher(facts.upstream));
        } catch (error) {
          log.withError(error).withFields({ upstreamId: target.id, probe }).warn('Ollama active probe failed');
          throw error;
        }
      });
    }
    return answer;
  },
});

export type OllamaRefreshProbesStage = ReturnType<typeof createRefreshProbes>;
