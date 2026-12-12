import { AffinityCodec, createLegacyAffinityIdentityResolver } from './affinity.ts';
import { createSidecarCodecFactory, type SidecarCodecFactory } from './sidecar-codec.ts';
import type { Repo } from '../../../../../repo/types.ts';
import type { GatewayAuth, GatewayServices } from '../../../common/index.ts';

interface ChatRequestCodecs {
  readonly sidecarCodecFactory: SidecarCodecFactory;
  readonly affinityCodec: AffinityCodec;
}

// Per-request chat codecs cached by `(auth, gatewayRepo)` so a parent request
// and its `subRequestServices()` share one `SidecarCodecFactory` decode cache
// and `AffinityCodec` while keeping `pipelines/common` free of chat imports.
const requestCodecsCache = new WeakMap<GatewayAuth, WeakMap<Repo, ChatRequestCodecs>>();

const chatCodecsFor = (services: Pick<GatewayServices, 'auth' | 'gatewayRepo'>): ChatRequestCodecs => {
  let byRepo = requestCodecsCache.get(services.auth);
  if (byRepo === undefined) {
    byRepo = new WeakMap();
    requestCodecsCache.set(services.auth, byRepo);
  }
  let codecs = byRepo.get(services.gatewayRepo);
  if (codecs === undefined) {
    const secret = services.auth.apiKey.serverSecret;
    codecs = {
      sidecarCodecFactory: createSidecarCodecFactory(secret),
      affinityCodec: new AffinityCodec(
        secret,
        createLegacyAffinityIdentityResolver(services.gatewayRepo),
      ),
    };
    byRepo.set(services.gatewayRepo, codecs);
  }
  return codecs;
};

export const sidecarCodecFactoryFor = (
  services: Pick<GatewayServices, 'auth' | 'gatewayRepo'>,
): SidecarCodecFactory => chatCodecsFor(services).sidecarCodecFactory;

export const affinityCodecFor = (
  services: Pick<GatewayServices, 'auth' | 'gatewayRepo'>,
): AffinityCodec => chatCodecsFor(services).affinityCodec;
