export type RuntimeKind = 'node' | 'cloudflare';

export interface RuntimeInfo {
  kind: RuntimeKind;
  runtimeLocation: string;
  pluginsSupported?: boolean;
}
