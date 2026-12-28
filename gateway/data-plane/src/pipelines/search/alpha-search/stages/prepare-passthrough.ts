import type { GatewayServices } from '../../../common/index.ts';
import { localApiError } from '../../../common/lib/openai-errors.ts';
import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '@floway-dev/gateway-catalog';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import {
  defineStep,
  filterHeaders,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import type { ProtocolOperationResult } from '@floway-dev/upstream';

const resolvePassthroughCandidates = async (
  config: WebSearchConfig['passthroughOpenAiSearch'],
  services: GatewayServices,
): Promise<readonly GatewayModelCandidate[]> => {
  if (!config.enabled) return [];
  const allowedUpstreamIds = services.auth.upstreamIds;
  const resolved: GatewayModelCandidate[] = [];
  for (const { upstreamId, model } of [config, ...(config.fallbacks ?? [])]) {
    if (allowedUpstreamIds !== null && !allowedUpstreamIds.includes(upstreamId)) continue;
    const { candidates } = await enumerateModelCandidates({
      subject: services.auth.user,
      upstreamIds: [upstreamId],
      randomizeUpstreams: false,
      model,
      kind: 'generation',
      repo: services.gatewayRepo,
    });
    resolved.push(...candidates.filter(candidate => candidate.upstream.id === upstreamId));
  }
  return resolved;
};

// Shared passthrough preparation for both the HTTP passthrough branch and the
// hosted web-search sub-request entry: resolves the ordered search targets,
// keeps strictly `x-codex-turn-metadata`, and strips caller `model`.
export const prepareAlphaSearchPassthroughStage = defineStep({
  name: 'gateway:alpha-search:prepare-passthrough',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.headers': required<HttpHeaders>(),
      payload: required<OpenAIAlphaSearchPayload>(),
    },
    provides: {
      'inbound.http.headers': required<HttpHeaders>(),
      candidates: required<readonly GatewayModelCandidate[]>(),
      payload: required<OpenAIAlphaSearchPayload>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'alphaSearch'>>(),
  },
  execute: async (req, scope) => {
    const webSearchConfig = await scope.services.localWebSearch.loadConfig();
    const candidates = await resolvePassthroughCandidates(
      webSearchConfig.passthroughOpenAiSearch,
      scope.services,
    );
    if (candidates.length === 0) {
      scope.services.dump?.error('gateway');
      // Keep the configured targets private when none are available to the caller.
      return { response: localApiError(404, 'Search model not found.') };
    }

    const forwardedHeaders = filterHeaders(
      req['inbound.http.headers'],
      name => name.toLowerCase() === 'x-codex-turn-metadata',
    );
    const { model: _callerModel, ...request } = req.payload;
    return await scope.next({
      ...req,
      'inbound.http.headers': forwardedHeaders,
      candidates,
      payload: request,
    });
  },
});
