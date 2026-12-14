import type { GatewayAuth } from '../../../common/index.ts';
import { AffinityCodec } from './affinity.ts';
import { createSidecarCodecFactory, type SidecarCodecFactory } from './sidecar-codec.ts';

// Per-auth chat codec caches so a parent request and its `subRequestServices()`
// share one `SidecarCodecFactory` decode cache or `AffinityCodec` without
// pulling chat imports into `pipelines/common`.
const sidecarCodecFactoryCache = new WeakMap<GatewayAuth, SidecarCodecFactory>();
const affinityCodecCache = new WeakMap<GatewayAuth, AffinityCodec>();

export const sidecarCodecFactoryFor = (auth: GatewayAuth): SidecarCodecFactory => {
  let factory = sidecarCodecFactoryCache.get(auth);
  if (factory === undefined) {
    factory = createSidecarCodecFactory(auth.apiKey.serverSecret);
    sidecarCodecFactoryCache.set(auth, factory);
  }
  return factory;
};

export const affinityCodecFor = (auth: GatewayAuth): AffinityCodec => {
  let codec = affinityCodecCache.get(auth);
  if (codec === undefined) {
    codec = new AffinityCodec(auth.apiKey.serverSecret);
    affinityCodecCache.set(auth, codec);
  }
  return codec;
};
