export type PluginPanelFetch = (
  input: Request | URL | string,
  init?: RequestInit,
) => Promise<Response>;

export interface PluginPanelLoadContext {
  readonly pluginId: string;
  readonly apiBase: string;
  readonly fetch: PluginPanelFetch;
  readonly signal: AbortSignal;
}

export type PluginPanelLoader<TData = unknown> = (
  ctx: PluginPanelLoadContext,
) => TData | Promise<TData>;

export interface PluginPanelProps<TData = unknown> {
  readonly pluginId: string;
  readonly apiBase: string;
  readonly fetch: PluginPanelFetch;
  readonly initialData: TData;
}
