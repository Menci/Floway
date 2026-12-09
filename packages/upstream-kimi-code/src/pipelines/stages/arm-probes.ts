import {
  assertKimiCodeUpstreamRecord,
  parseKimiCodeUpstreamSnapshot,
  type KimiCodeUpstreamConfig,
} from '../../config.ts';
import {
  isKimiCodeAccountProbeDue,
  isKimiCodeUsageProbeDue,
  refreshKimiCodeAccountProbe,
  refreshKimiCodeUsageProbe,
} from '../../probe.ts';
import { readKimiCodeUpstreamState } from '../../state.ts';
import {
  required,
  type Result,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamBaseSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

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

// Arm active quota/account probes strictly on 2xx completions and 403/429
// plan/quota refusals (forcing /usages on 403/429); unrelated 4xx/5xx and
// transport failures leave probes idle.
// https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
const armKimiCodeProbesForHead = (
  upstream: UpstreamSnapshot,
  config: KimiCodeUpstreamConfig,
  head: Result<HttpResponseHead, HttpTransportFailure>,
  scope: Pick<StageScope<UpstreamServices>, 'detach'>,
): void => {
  if (!head.ok) return;
  const { status } = head.value;
  if ((status >= 200 && status < 300) || status === 403 || status === 429) {
    detachKimiCodeProbes(upstream, config, scope, status === 403 || status === 429);
  }
};

// Mounted on billable Kimi Code operations to schedule detached usage and
// account refreshes from the observed HTTP response head.
export const kimiCodeArmProbesStage: Step<
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
> = upstreamBaseSpace.stage.step({
  name: 'kimi-code:arm-probes',
  request: {
    needs: {
      upstream: required,
    },
  },
  response: {
    needs: {
      'outbound.http.head': required,
    },
  },
  execute: async (req, scope) => {
    const config = parseKimiCodeUpstreamSnapshot(req.upstream);
    const res = await scope.next(req);
    armKimiCodeProbesForHead(req.upstream, config, res['outbound.http.head'], scope);
    return res;
  },
});
