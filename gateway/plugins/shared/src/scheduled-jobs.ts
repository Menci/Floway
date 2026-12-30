import type { PluginFileStore, PluginKvStore } from './storage.ts';

export interface PluginScheduledJobContext {
  readonly signal: AbortSignal;
  readonly runtimeLocation: string | null;
  readonly kv: PluginKvStore;
  readonly files: PluginFileStore;
}

export type PluginScheduledJobHandler = (
  ctx: PluginScheduledJobContext,
) => void | Promise<void>;
