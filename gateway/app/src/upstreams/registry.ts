// Side-effect imports register every built-in upstream package into the
// process-wide `upstreamRegistry` singleton exported by `@floway-dev/upstream`.
import {
  upstreamRegistry,
  type FlagDefaults,
  type UpstreamKind,
  type UpstreamRegistration,
} from '@floway-dev/upstream';
import '@floway-dev/upstream-azure';
import '@floway-dev/upstream-chatgpt';
import '@floway-dev/upstream-claude-code';
import '@floway-dev/upstream-copilot';
import '@floway-dev/upstream-custom';
import '@floway-dev/upstream-kimi-code';
import '@floway-dev/upstream-ollama';
import '@floway-dev/upstream-vertex';

export const getUpstreamRegistration = (kind: UpstreamKind): UpstreamRegistration =>
  upstreamRegistry.get(kind);

export const flagDefaultsForKind = (kind: UpstreamKind): FlagDefaults =>
  upstreamRegistry.get(kind).defaultFlags;
