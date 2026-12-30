import type { PluginServerContext } from '@floway-dev/plugin-contracts';

export interface ScheduledJobRunContext extends PluginServerContext {
  /** Aborted when the job exceeds the host lock window. */
  readonly signal: AbortSignal;
  /** Host location code (such as a Cloudflare PoP IATA code like `'SJC'` or Node `RUNTIME_LOCATION`), or `null` when unavailable. */
  readonly runtimeLocation: string | null;
}

/** Invoked when a due job is claimed; throwing or exceeding the lock window records the failure and waits a full `intervalMs` before the next claim. */
export type PluginScheduledJobHandler = (
  ctx: ScheduledJobRunContext,
) => void | Promise<void>;
