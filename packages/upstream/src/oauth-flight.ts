import type { UpstreamServices } from './upstream.ts';
import type { HttpHeaders } from '@floway-dev/http';
import type { WorkerScope } from '@floway-dev/pipeline';

// Terminal OAuth error codes on refresh-token exchanges: every code here
// signals a dead credential that only operator re-import recovers.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/token_refresh_service.go#L429-L451
export const REFRESH_TERMINAL_OAUTH_CODES: ReadonlySet<string> = new Set([
  'app_session_terminated',
  'invalid_grant',
  'invalid_refresh_token',
  'invalid_client',
  'unauthorized_client',
  'access_denied',
]);

export const abortReasonMessage = (reason: unknown): string => {
  if (reason instanceof Error) return reason.message || reason.name;
  return String(reason);
};

export const readHeaderValue = (headers: Headers | HttpHeaders, name: string): string | null => {
  if (headers instanceof Headers) return headers.get(name);
  const target = name.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of headers) {
    if (key.toLowerCase() === target && typeof value === 'string') {
      values.push(value);
    }
  }
  return values.length === 0 ? null : values.join(', ');
};

export interface InFlightOAuthRefresh<T> {
  readonly promise: Promise<T>;
  activeWaiters: number;
  reportedToWaitUntil: boolean;
}

export type ResolvedOAuthFlight<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly aborted: true };

export type DetachOAuthFlight = (
  worker: (scope: WorkerScope<UpstreamServices>) => Promise<unknown>,
) => void;

export const raceFlightWithSignal = async <T>(
  flight: InFlightOAuthRefresh<T>,
  signal: AbortSignal | undefined,
  detach: DetachOAuthFlight | undefined,
): Promise<ResolvedOAuthFlight<T>> => {
  if (signal?.aborted) {
    return { ok: false, aborted: true };
  }

  flight.activeWaiters += 1;
  if (detach !== undefined) {
    detach(async () => {
      try {
        await flight.promise;
      } catch (error) {
        if (flight.activeWaiters === 0 && !flight.reportedToWaitUntil) {
          flight.reportedToWaitUntil = true;
          throw error;
        }
      }
    });
  }

  if (signal === undefined) {
    return { ok: true, value: await flight.promise };
  }

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<ResolvedOAuthFlight<T>>(resolve => {
    onAbort = () => {
      flight.activeWaiters -= 1;
      resolve({ ok: false, aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([
      flight.promise.then((value): ResolvedOAuthFlight<T> => ({ ok: true, value })),
      aborted,
    ]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
};

export const startDetachedRefreshFlight = <T, F extends InFlightOAuthRefresh<T> = InFlightOAuthRefresh<T>>(
  registry: Map<string, F>,
  key: string,
  run: () => Promise<T>,
  createFlight: (base: InFlightOAuthRefresh<T>) => F = base => base as F,
): F => {
  const promise = run();
  // Prevent premature unhandledRejection when the sole waiter aborts before the
  // detached worker observes settlement; waiters and detach still observe errors.
  void promise.catch(() => undefined);

  const flight = createFlight({
    promise,
    activeWaiters: 0,
    reportedToWaitUntil: false,
  });
  registry.set(key, flight);
  const cleanup = () => {
    if (registry.get(key) === flight) {
      registry.delete(key);
    }
  };
  void promise.then(cleanup, cleanup);
  return flight;
};
