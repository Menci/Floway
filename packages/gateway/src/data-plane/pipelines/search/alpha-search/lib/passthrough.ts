import type { WebSearchConfig } from '../../../../tools/web-search/types.ts';
import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '../../../../upstreams/resolution.ts';
import type { GatewayServices } from '../../../common/index.ts';
import { jsonUpstreamError } from '@floway-dev/upstream';

// The configured passthrough model is private; missing models, disabled
// passthrough, and missing caller grants share the same 404 response.
export const searchModelNotFoundError = () =>
  jsonUpstreamError('rejected', 404, { error: { message: 'Search model not found.', type: 'api_error' } });

export const resolvePassthroughCandidates = async (
  config: WebSearchConfig['passthroughOpenAiSearch'],
  services: GatewayServices,
): Promise<readonly GatewayModelCandidate[]> => {
  if (!config.enabled) return [];
  const allowedUpstreamIds = services.auth.upstreamIds;
  if (allowedUpstreamIds !== null && !allowedUpstreamIds.includes(config.upstreamId)) {
    return [];
  }
  const { candidates } = await enumerateModelCandidates({
    subject: services.auth.user,
    upstreamIds: [config.upstreamId],
    randomizeUpstreams: false,
    model: config.model,
    kind: 'chat',
    repo: services.gatewayRepo,
  });
  return candidates.filter(candidate => candidate.upstream.id === config.upstreamId);
};
