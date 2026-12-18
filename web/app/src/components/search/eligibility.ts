import type { ControlPlaneModel, UpstreamRecord } from '../../api/types';
import { upstreamWebRegistry } from '../../upstreams';

// Search passthrough sends a chat completion to the upstream it names, so the
// model it picks has to be one that upstream actually serves on that endpoint.
export const servesChatFor = (model: ControlPlaneModel, upstreamId: string) =>
  model.kind === 'chat' && model.upstreams.some(binding => binding.id === upstreamId);

export const eligibleSearchUpstreams = (upstreams: readonly UpstreamRecord[], models: readonly ControlPlaneModel[]) =>
  upstreams.filter(upstream => upstream.enabled
    && upstreamWebRegistry.has(upstream.kind)
    && upstreamWebRegistry.get(upstream.kind).supportsExternalWebSearch === true
    && models.some(model => servesChatFor(model, upstream.id)));
