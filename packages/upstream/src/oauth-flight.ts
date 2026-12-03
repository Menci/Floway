import type { HttpHeaders } from '@floway-dev/http';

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
  if (typeof reason === 'string') return reason;
  try {
    if (reason instanceof Error) return reason.message || reason.name || 'Error';
    return String(reason);
  } catch {
    try {
      return Object.prototype.toString.call(reason);
    } catch {
      return 'aborted';
    }
  }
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
  rejectionObserved: boolean;
  reportedToWaitUntil: boolean;
}

export type ResolvedOAuthFlight<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly aborted: true };

export type DetachOAuthFlight = (worker: () => Promise<unknown>) => void;

export interface StartOAuthRefreshFlightOptions<T, F extends InFlightOAuthRefresh<T> = InFlightOAuthRefresh<T>> {
  // Supplied ONLY by the initiating data-plane request so its own `waitUntil`
  // keeps the token refresh and persistence alive. Coalesced waiters never
  // attach another request's in-flight I/O promise to their own `waitUntil`.
  readonly detach?: DetachOAuthFlight;
  readonly createFlight?: (base: InFlightOAuthRefresh<T>) => F;
}

// Races a single caller against an existing or newly initiated OAuth refresh
// flight. Never accepts `detach` so coalesced callers cannot register the
// initiator's I/O promise on a different request's `waitUntil` context.
export const raceFlightWithSignal = async <T>(
  flight: InFlightOAuthRefresh<T>,
  signal: AbortSignal | undefined,
): Promise<ResolvedOAuthFlight<T>> => {
  if (signal?.aborted) {
    // Attach a non-observing handler so a pre-aborted caller on a non-detached
    // flight cannot trigger `unhandledRejection`, while leaving
    // `rejectionObserved` false so an initiator's `detach` still reports.
    void flight.promise.then(undefined, () => undefined);
    return { ok: false, aborted: true };
  }

  if (signal === undefined) {
    try {
      return { ok: true, value: await flight.promise };
    } catch (error) {
      flight.rejectionObserved = true;
      throw error;
    }
  }

  return await new Promise<ResolvedOAuthFlight<T>>((resolve, reject) => {
    let done = false;
    const onAbort = (): void => {
      if (done) return;
      done = true;
      resolve({ ok: false, aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });

    flight.promise.then(
      value => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        resolve({ ok: true, value });
      },
      error => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', onAbort);
        flight.rejectionObserved = true;
        reject(error);
      },
    );
  });
};

// Starts one single-flight OAuth refresh-and-persist task in `registry`.
// Cleanup runs inside `try/finally` on the flight promise itself without a
// blanket `.catch(() => {})` so non-detached callers always observe original
// rejections. When `detach` is provided by the initiator, only that initiator's
// `waitUntil` observes the task and reports errors if no live waiter observed
// the rejection.
export const startOAuthRefreshFlight = <T, F extends InFlightOAuthRefresh<T> = InFlightOAuthRefresh<T>>(
  registry: Map<string, F>,
  key: string,
  run: () => Promise<T>,
  options?: StartOAuthRefreshFlightOptions<T, F>,
): F => {
  let settled = false;
  const slot: { flight?: F } = {};
  const promise = (async (): Promise<T> => {
    try {
      return await run();
    } finally {
      settled = true;
      if (slot.flight !== undefined && registry.get(key) === slot.flight) {
        registry.delete(key);
      }
    }
  })();

  const base: InFlightOAuthRefresh<T> = {
    promise,
    rejectionObserved: false,
    reportedToWaitUntil: false,
  };
  const flight = options?.createFlight ? options.createFlight(base) : (base as F);
  slot.flight = flight;
  if (!settled) {
    registry.set(key, flight);
  }

  if (options?.detach !== undefined) {
    options.detach(async () => {
      try {
        await promise;
      } catch (error) {
        // Yield a microtask turn so every same-tick waiter rejection reaction
        // on `flight.promise` runs before deciding whether any live caller
        // observed the failure.
        await Promise.resolve();
        if (!flight.rejectionObserved && !flight.reportedToWaitUntil) {
          flight.reportedToWaitUntil = true;
          throw error;
        }
      }
    });
  }

  return flight;
};
