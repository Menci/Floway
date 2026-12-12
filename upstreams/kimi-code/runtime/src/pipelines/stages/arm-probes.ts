import {
  assertKimiCodeUpstreamRecord,
  parseKimiCodeConfigFromSnapshot,
  type KimiCodeUpstreamConfig,
} from '../../config.ts';
import {
  isKimiCodeAccountProbeDue,
  isKimiCodeUsageProbeDue,
  refreshKimiCodeAccountProbe,
  refreshKimiCodeUsageProbe,
} from '../../probe.ts';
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
import { readKimiCodeUpstreamState } from '@floway-dev/upstream-kimi-code-shared';

export const detachKimiCodeProbes = (
  upstream: UpstreamSnapshot,
  config: KimiCodeUpstreamConfig,
  scope: Pick<StageScope<UpstreamServices>, 'detach'>,
  forceUsage: boolean,
): void => {
  if (upstream.id === '') return;
  scope.detach(async (services, log) => {
    const repo = services.repo;
    const saved = await repo.upstreams.getById(upstream.id);
    if (saved === null || saved.version !== upstream.version) return;
    const savedConfig = assertKimiCodeUpstreamRecord(saved).config;
    if (savedConfig.apiKey !== config.apiKey || savedConfig.region !== config.region) return;

    const state = readKimiCodeUpstreamState(saved.state);
    const now = Date.now();
    const fetcher = services.http.fetcher(upstream);
    const tasks: Promise<unknown>[] = [];

    if (forceUsage || isKimiCodeUsageProbeDue(state, now)) {
      tasks.push(
        refreshKimiCodeUsageProbe(upstream.id, config, fetcher, repo, upstream.version).catch((error: unknown) => {
          log.warn(`Failed to refresh Kimi Code usage for ${upstream.id}`, { error });
        }),
      );
    }

    if (isKimiCodeAccountProbeDue(state, now)) {
      tasks.push(
        refreshKimiCodeAccountProbe(upstream.id, config, fetcher, repo, upstream.version).catch((error: unknown) => {
          log.warn(`Failed to refresh Kimi Code account for ${upstream.id}`, { error });
        }),
      );
    }

    if (tasks.length > 0) await Promise.all(tasks);
  });
};

// Arm active quota/account probes strictly on framed 2xx completions and
// 403/429 plan/quota refusals (forcing /usages on 403/429); unrelated 4xx/5xx,
// post-head body-read failures, and pre-head transport/abort failures leave
// probes idle.
// https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
const armKimiCodeProbesForFramedResponse = (
  upstream: UpstreamSnapshot,
  config: KimiCodeUpstreamConfig,
  framed: Result<OutboundHttpFramedResponse, HttpTransportFailure>,
  scope: Pick<StageScope<UpstreamServices>, 'detach'>,
): void => {
  if (!framed.ok) return;
  if (framed.value.kind === 'ok') {
    detachKimiCodeProbes(upstream, config, scope, false);
    return;
  }
  if (
    framed.value.kind === 'error-body'
    && (framed.value.head.status === 403 || framed.value.head.status === 429)
  ) {
    detachKimiCodeProbes(upstream, config, scope, true);
  }
};

// Mounted on billable Kimi Code operations directly above `read-http-response`
// to schedule detached usage and account refreshes from framed HTTP outcomes.
export const kimiCodeArmProbesStage = defineStep({
  name: 'kimi-code:arm-probes',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
    },
  },
  response: {
    needs: {
      'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
    },
  },
  execute: async (req, scope) => {
    const config = parseKimiCodeConfigFromSnapshot(req.upstream);
    const res = await scope.next(req);
    armKimiCodeProbesForFramedResponse(req.upstream, config, res['outbound.http.framed'], scope);
    return res;
  },
});
