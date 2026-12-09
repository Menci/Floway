import type { OperationErrorResponse } from './pipeline/error.ts';
import { HTTP_TRANSPORT_FAILURE } from '@floway-dev/http';
import { err, ok, setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';

// Bounded well below workerd's 30-second waitUntil ceiling so a hung refresh
// cannot outlive isolate teardown or keep an in-isolate registry entry alive.
const DEFAULT_OAUTH_REFRESH_TIMEOUT_MS = 15_000;

export type OAuthDetach = (worker: () => void | Promise<void>) => void;

export class OAuthRefreshTimeoutError extends Error {
  override readonly name = 'OAuthRefreshTimeoutError';
  readonly [HTTP_TRANSPORT_FAILURE] = true;
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`OAuth token refresh timed out after ${timeoutMs}ms`);
    this.timeoutMs = timeoutMs;
  }
}

export class OAuthTokenRateLimitError extends Error {
  override readonly name = 'OAuthTokenRateLimitError';
  readonly status: number;
  readonly body: BufferedHttpBody;
  readonly retryAfter: string | null;
  readonly headers: HttpHeaders;
  readonly dialStartedAt?: number;

  constructor(args: {
    readonly status?: number;
    readonly message: string;
    readonly body?: BufferedHttpBody;
    readonly retryAfter?: string | null;
    readonly headers?: HttpHeaders;
    readonly dialStartedAt?: number;
  }) {
    super(args.message);
    this.status = args.status ?? 429;
    const retryAfter = args.retryAfter ?? null;
    this.retryAfter = retryAfter;
    let headers: HttpHeaders = args.headers === undefined
      ? []
      : args.headers.map(([name, value]): [string, HttpHeaders[number][1]] => [name, value]);
    if (retryAfter !== null && retryAfter !== '') {
      headers = setHeader(headers, 'retry-after', retryAfter);
    }
    this.headers = headers;
    this.body = args.body ?? { kind: 'none' };
    if (args.dialStartedAt !== undefined) {
      this.dialStartedAt = args.dialStartedAt;
    }
  }

  toErrorResponse(): OperationErrorResponse<never> {
    return {
      'outbound.http.head': ok({ status: this.status, headers: this.headers }),
      ...(this.dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': this.dialStartedAt }),
      response: err({ kind: 'raw', body: this.body }),
    };
  }
}

export const isOAuthTokenRateLimitError = (error: unknown): error is OAuthTokenRateLimitError =>
  error instanceof OAuthTokenRateLimitError;

const abortErrorForSignal = (signal: AbortSignal): unknown =>
  signal.reason !== undefined
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');

const raceWithSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(abortErrorForSignal(signal));

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortErrorForSignal(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
};

const runWithTimeout = async <T>(
  execute: (flightSignal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<T> => {
  const timeoutController = new AbortController();
  const flightSignal = callerSignal === undefined
    ? timeoutController.signal
    : AbortSignal.any([callerSignal, timeoutController.signal]);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new OAuthRefreshTimeoutError(timeoutMs);
      timeoutController.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });
  timeoutPromise.then(undefined, () => {});

  const execution = (async (): Promise<T> => await execute(flightSignal))();
  execution.then(undefined, () => {});

  try {
    return await Promise.race([execution, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

export interface RunSingleFlightOptions<T> {
  readonly key: string;
  readonly signal?: AbortSignal;
  readonly detach?: OAuthDetach;
  readonly timeoutMs?: number;
  readonly execute: (flightSignal: AbortSignal) => Promise<T>;
}

export interface OAuthFlightRegistry {
  readonly runSingleFlight: <T>(options: RunSingleFlightOptions<T>) => Promise<T>;
  readonly inFlightSize: () => number;
}

export interface CreateOAuthFlightRegistryOptions {
  readonly timeoutMs?: number;
}

export const createOAuthFlightRegistry = (
  registryOptions: CreateOAuthFlightRegistryOptions = {},
): OAuthFlightRegistry => {
  const defaultTimeoutMs = registryOptions.timeoutMs ?? DEFAULT_OAUTH_REFRESH_TIMEOUT_MS;
  const inFlight = new Map<string, Promise<unknown>>();

  const runSingleFlight = async <T>(options: RunSingleFlightOptions<T>): Promise<T> => {
    const { key, signal, detach, execute } = options;
    const effectiveTimeoutMs = options.timeoutMs ?? defaultTimeoutMs;

    const existing = inFlight.get(key) as Promise<T> | undefined;
    if (existing !== undefined) {
      return await raceWithSignal(existing, signal);
    }

    if (signal?.aborted) {
      throw abortErrorForSignal(signal);
    }

    // Without a detach hook (waitUntil), a flight's I/O dies with the request
    // context. Never publish such a flight into the isolate-wide registry where
    // sibling requests could join a doomed refresh.
    if (detach === undefined) {
      return await raceWithSignal(runWithTimeout(execute, effectiveTimeoutMs, signal), signal);
    }

    let resolveFlight!: (value: T) => void;
    let rejectFlight!: (reason?: unknown) => void;
    const flightPromise = new Promise<T>((resolve, reject) => {
      resolveFlight = resolve;
      rejectFlight = reject;
    });
    flightPromise.then(undefined, () => {});

    inFlight.set(key, flightPromise);
    try {
      detach(async () => {
        try {
          await flightPromise;
        } catch {
          // Waiters observe refresh rejections directly; detaching keeps the
          // isolate alive so in-progress token rotation persists cleanly.
        }
      });
    } catch (error) {
      if (inFlight.get(key) === flightPromise) inFlight.delete(key);
      throw error;
    }

    // Start execute() and arm the refresh deadline only after detach() has
    // synchronously accepted the background anchor.
    void runWithTimeout(execute, effectiveTimeoutMs).then(
      value => {
        if (inFlight.get(key) === flightPromise) inFlight.delete(key);
        resolveFlight(value);
      },
      error => {
        if (inFlight.get(key) === flightPromise) inFlight.delete(key);
        rejectFlight(error);
      },
    );

    return await raceWithSignal(flightPromise, signal);
  };

  return {
    runSingleFlight,
    inFlightSize: () => inFlight.size,
  };
};

const defaultOAuthFlightRegistry: OAuthFlightRegistry = createOAuthFlightRegistry();

export interface OAuthAccountState<TEntry, TAccount = unknown> {
  readonly account: TAccount;
  readonly active: boolean;
  readonly refreshToken: string | null;
  readonly accessToken: TEntry | null;
  readonly accessTokenUsable: boolean;
}

export interface OAuthTokenResolution<TEntry> {
  readonly entry: TEntry;
  readonly freshlyMinted: boolean;
}

export interface ResolveOAuthAccessTokenOptions<TEntry, TMinted, TAccount = unknown> {
  readonly registry?: OAuthFlightRegistry;
  readonly key: string;
  readonly force?: boolean;
  readonly signal?: AbortSignal;
  readonly detach?: OAuthDetach;
  readonly timeoutMs?: number;
  readonly loadAccount: (flightSignal: AbortSignal) => Promise<OAuthAccountState<TEntry, TAccount>>;
  readonly loadForRecovery?: (flightSignal: AbortSignal) => Promise<OAuthAccountState<TEntry, TAccount> | null>;
  readonly onUnrefreshable: (
    state: OAuthAccountState<TEntry, TAccount>,
    force: boolean,
  ) => Promise<OAuthTokenResolution<TEntry>> | OAuthTokenResolution<TEntry>;
  readonly mint: (refreshToken: string, state: OAuthAccountState<TEntry, TAccount>, flightSignal: AbortSignal) => Promise<TMinted>;
  readonly persist: (minted: TMinted, state: OAuthAccountState<TEntry, TAccount>) => Promise<TEntry>;
  readonly isRefreshRaceError: (error: unknown) => boolean;
  readonly onRefreshRaceRecovered?: (reread: OAuthAccountState<TEntry, TAccount>) => void;
  readonly onRefreshError?: (error: unknown, state: OAuthAccountState<TEntry, TAccount>) => Promise<void> | void;
}

export const resolveOAuthAccessToken = async <TEntry, TMinted, TAccount = unknown>(
  options: ResolveOAuthAccessTokenOptions<TEntry, TMinted, TAccount>,
): Promise<OAuthTokenResolution<TEntry>> => {
  const registry = options.registry ?? defaultOAuthFlightRegistry;

  const resolveOnce = async (
    flightSignal: AbortSignal,
    recoveryAllowed: boolean,
    force: boolean,
  ): Promise<OAuthTokenResolution<TEntry>> => {
    const state = await options.loadAccount(flightSignal);
    if (!force && state.accessToken !== null && state.accessTokenUsable) {
      return { entry: state.accessToken, freshlyMinted: false };
    }
    if (state.refreshToken === null) {
      return await options.onUnrefreshable(state, force);
    }

    const usedRefreshToken = state.refreshToken;
    let minted: TMinted;
    try {
      minted = await options.mint(usedRefreshToken, state, flightSignal);
    } catch (error) {
      if (recoveryAllowed && options.isRefreshRaceError(error)) {
        const reread = options.loadForRecovery !== undefined
          ? await options.loadForRecovery(flightSignal)
          : await options.loadAccount(flightSignal).catch(() => null);
        if (
          reread !== null
          && reread.active
          && reread.refreshToken !== null
          && reread.refreshToken !== usedRefreshToken
        ) {
          options.onRefreshRaceRecovered?.(reread);
          if (reread.accessToken !== null && reread.accessTokenUsable) {
            return { entry: reread.accessToken, freshlyMinted: false };
          }
          return await resolveOnce(flightSignal, false, false);
        }
      }
      await options.onRefreshError?.(error, state);
      throw error;
    }

    const entry = await options.persist(minted, state);
    return { entry, freshlyMinted: true };
  };

  const force = options.force === true;
  return await registry.runSingleFlight({
    key: JSON.stringify([options.key, force]),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.detach === undefined ? {} : { detach: options.detach }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    execute: flightSignal => resolveOnce(flightSignal, true, force),
  });
};
