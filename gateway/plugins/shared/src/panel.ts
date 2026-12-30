export type PluginPanelFetch = (
  input: Request | URL | string,
  init?: RequestInit,
) => Promise<Response>;

export interface PluginPanelProps {
  readonly pluginId: string;
  readonly apiBase: string;
  readonly fetch: PluginPanelFetch;
}
