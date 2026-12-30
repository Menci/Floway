import type { PluginServerContext } from './host-import.ts';

/** Execution-time server context passed to a claimed scheduled job handler. */
export interface ScheduledJobRunContext extends PluginServerContext {
  /** Aborted if the job exceeds the host lock window (5 minutes). */
  readonly signal: AbortSignal;
  /** Runtime location identifier (Cloudflare PoP IATA code e.g. `'SJC'`, Node `RUNTIME_LOCATION` default `'LOCAL'`, or `null`). */
  readonly runtimeLocation: string | null;
}

/** Executed when the host claims a due scheduled job; throwing or exceeding the lock window records `last_error` and advances `last_run_at`. */
export type PluginScheduledJobHandler = (
  ctx: ScheduledJobRunContext,
) => void | Promise<void>;
