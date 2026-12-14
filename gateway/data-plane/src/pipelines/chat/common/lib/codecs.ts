import { AffinityCodec } from './affinity.ts';
import { createSidecarCodecFactory, type SidecarCodecFactory } from './sidecar-codec.ts';
import type { GatewayAuth, GatewayServices } from '../../../common/index.ts';

interface ChatRequestCodecs {
  readonly sidecarCodecFactory: SidecarCodecFactory;
  readonly affinityCodec: AffinityCodec;
}

// Per-request chat codecs cached by `GatewayAuth` so a parent request and its
// `subRequestServices()` share one `SidecarCodecFactory` decode cache and
// `AffinityCodec` while keeping `pipelines/common` free of chat imports.
const requestCodecsCache = new WeakMap<GatewayAuth, ChatRequestCodecs>();

const chatCodecsFor = (services: Pick<GatewayServices, 'auth'>): ChatRequestCodecs => {
  let codecs = requestCodecsCache.get(services.auth);
  if (codecs === undefined) {
    const secret = services.auth.apiKey.serverSecret;
    codecs = {
      sidecarCodecFactory: createSidecarCodecFactory(secret),
      affinityCodec: new AffinityCodec(secret),
    };
    requestCodecsCache.set(services.auth, codecs);
  }
  return codecs;
};

export const sidecarCodecFactoryFor = (
  services: Pick<GatewayServices, 'auth'>,
): SidecarCodecFactory => chatCodecsFor(services).sidecarCodecFactory;

export const affinityCodecFor = (
  services: Pick<GatewayServices, 'auth'>,
): AffinityCodec => chatCodecsFor(services).affinityCodec;
