import { entryMatchesColo } from './colo-match.ts';
import type { ProxyEntry } from './proxy-catalog.ts';
import type { ProxyDialBackoffPolicy, Repo } from '@floway-dev/gateway-repo';
import { findHttpBodySourceError, WebSocketUpgradeRejectedError } from '@floway-dev/http';
import type { SocketDial } from '@floway-dev/platform';
import { ProxyDialError } from '@floway-dev/proxy';
import { DIRECT_CONNECT_ID, DIRECT_FETCH_ID, isDirectFallbackId, type ProxyFallbackEntry } from '@floway-dev/upstream-shared';

// Bounds for the doubling dial cooldown schedule applied per (proxy, upstream) pair.
const PROXY_DIAL_BACKOFF_POLICY: ProxyDialBackoffPolicy = {
  initialDelaySeconds: 60,
  maxDelaySeconds: 3600,
};

export interface FallbackDialConfig {
  readonly repo: Pick<Repo, 'proxyBackoffs'>;
  // Backoff rows belong to a persisted (proxy, upstream) pair. Null marks a
  // dialer with no saved policy behind it, such as an edit-form probe, which
  // neither consults nor records backoff state.
  readonly upstreamId: string | null;
  readonly fallbackList: readonly ProxyFallbackEntry[];
  readonly proxyById: ReadonlyMap<string, ProxyEntry>;
  readonly runtimeLocation: string | null;
  readonly socketDial: () => SocketDial;
}

export interface ResolvedFallbackPlan {
  readonly list: readonly string[];
  readonly hasDialTransport: boolean;
  readonly hasDirectFetch: boolean;
  readonly directFetchBeforeDialTransport: boolean;
}

export interface TwoPassDialHandlers<TResult> {
  readonly runDirectFetch: () => Promise<TResult>;
  readonly runDirectConnect: (socketDial: SocketDial) => Promise<TResult>;
  readonly runProxied: (entry: ProxyEntry, socketDial: SocketDial) => Promise<TResult>;
}

// Colo filter precedes the implicit direct-connect collapse so a fully-excluded
// list behaves like an empty list and gets the direct-connect fallback, rather
// than throwing because pass 1 had no candidates.
export const resolveFallbackPlan = (
  fallbackList: readonly ProxyFallbackEntry[],
  runtimeLocation: string | null,
): ResolvedFallbackPlan => {
  const matched = fallbackList.filter(entry => entryMatchesColo(entry, runtimeLocation));
  const list = matched.length > 0 ? matched.map(entry => entry.id) : [DIRECT_CONNECT_ID];
  const hasDialTransport = list.some(id => id !== DIRECT_FETCH_ID);
  const hasDirectFetch = list.includes(DIRECT_FETCH_ID);
  const directFetchBeforeDialTransport = hasDialTransport
    && hasDirectFetch
    && list.indexOf(DIRECT_FETCH_ID) < list.length - 1;
  return { list, hasDialTransport, hasDirectFetch, directFetchBeforeDialTransport };
};

// Two-pass dial strategy shared by HTTP and WebSocket egress:
// Pass 1 skips proxies with an active backoff row; Pass 2 retries only entries
// skipped in Pass 1 so a single failure never double-steps the backoff schedule.
export const runTwoPassDial = async <TResult>(
  config: FallbackDialConfig,
  plan: ResolvedFallbackPlan,
  signal: AbortSignal | null | undefined,
  handlers: TwoPassDialHandlers<TResult>,
): Promise<TResult> => {
  const errors: unknown[] = [];

  // Backoff rows only ever exist for operator-managed proxies, so a direct-only
  // list pays zero store round-trips.
  const skip = new Set<string>();
  if (config.upstreamId !== null && plan.list.some(id => !isDirectFallbackId(id))) {
    const active = await config.repo.proxyBackoffs.listForUpstream(config.upstreamId);
    const now = Math.floor(Date.now() / 1000);
    for (const row of active) {
      if (row.expiresAt > now) skip.add(row.proxyId);
    }
  }

  const triedThisCall = new Set<string>();
  for (const id of plan.list) {
    if (skip.has(id)) continue;
    triedThisCall.add(id);
    const attempt = await tryEntry(id, config, plan.hasDirectFetch, signal, handlers, errors);
    if (attempt.ok) return attempt.value;
  }

  for (const id of plan.list) {
    if (triedThisCall.has(id)) continue;
    const attempt = await tryEntry(id, config, plan.hasDirectFetch, signal, handlers, errors);
    if (attempt.ok) return attempt.value;
  }

  if (errors.length === 1) throw errors[0];
  throw new AggregateError(errors, 'all proxies failed at the dial layer');
};

type EntryAttempt<TResult> =
  | { readonly ok: true; readonly value: TResult }
  | { readonly ok: false };

const tryEntry = async <TResult>(
  id: string,
  config: FallbackDialConfig,
  hasDirectFetch: boolean,
  signal: AbortSignal | null | undefined,
  handlers: TwoPassDialHandlers<TResult>,
  errors: unknown[],
): Promise<EntryAttempt<TResult>> => {
  const { upstreamId } = config;
  let directSocketDial: SocketDial | undefined;
  try {
    if (id === DIRECT_FETCH_ID) {
      return { ok: true, value: await handlers.runDirectFetch() };
    }
    if (id === DIRECT_CONNECT_ID) {
      const socketDial = config.socketDial();
      directSocketDial = socketDial;
      return { ok: true, value: await handlers.runDirectConnect(socketDial) };
    }
    const entry = config.proxyById.get(id);
    if (!entry) {
      errors.push(new ProxyDialError(`unknown proxy id in fallback list: ${id}`, 'config'));
      return { ok: false };
    }
    const value = await handlers.runProxied(entry, config.socketDial());
    if (upstreamId !== null) {
      try {
        await config.repo.proxyBackoffs.recordDialSuccess(id, upstreamId);
      } catch (recordErr) {
        console.warn(`failed to clear proxy backoff for ${id}/${upstreamId}:`, recordErr);
      }
    }
    return { ok: true, value };
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    // Local body-source faults and server-side HTTP upgrade rejections (e.g.
    // 429 / 403 / 404) are not proxy dial faults and must propagate immediately.
    const bodySourceError = findHttpBodySourceError(err);
    if (bodySourceError !== null) {
      throw bodySourceError;
    }
    if (err instanceof WebSocketUpgradeRejectedError) {
      throw err;
    }
    if (id === DIRECT_FETCH_ID) {
      errors.push(err);
      return { ok: false };
    }
    if (id === DIRECT_CONNECT_ID) {
      if (err instanceof ProxyDialError) {
        // On Cloudflare, a rejected raw socket.opened (e.g. Cloudflare-proxied
        // destination IP) falls back to runtime fetch when direct_fetch is not
        // already in the list.
        if (!hasDirectFetch && err.stage === 'tcp-connect' && directSocketDial?.shouldConnectErrorFallbackToFetch?.(err.cause)) {
          return { ok: true, value: await handlers.runDirectFetch() };
        }
        errors.push(err);
        return { ok: false };
      }
      throw err;
    }
    if (err instanceof ProxyDialError) {
      errors.push(err);
      if (upstreamId !== null) {
        try {
          await config.repo.proxyBackoffs.recordDialFailure(
            id,
            upstreamId,
            `[${err.stage}] ${err.message}`,
            PROXY_DIAL_BACKOFF_POLICY,
          );
        } catch (recordErr) {
          console.warn(`failed to persist proxy backoff for ${id}/${upstreamId}:`, recordErr);
        }
      }
      return { ok: false };
    }
    throw err;
  }
};
