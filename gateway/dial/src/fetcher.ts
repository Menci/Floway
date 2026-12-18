import { resolveFallbackPlan, runTwoPassDial, type FallbackDialConfig } from './fallback.ts';
import { createReplayableRequest } from './replayable-request.ts';
import { runUpstreamTransport } from './transport-error.ts';
import type { Fetcher, FetchInit, HttpContentDecoders, HttpRequest } from '@floway-dev/http';
import type {
  HttpDialOptions,
  ProxyConfig,
  ProxyRequestTarget,
} from '@floway-dev/proxy';
import { DIRECT_FETCH_ID } from '@floway-dev/upstream-shared';

interface CreateFetcherInput extends FallbackDialConfig {
  // Injected so the fetcher stays runtime-agnostic — the composition root
  // chooses the concrete dial/fetch implementations.
  runProxied: (
    config: ProxyConfig,
    target: ProxyRequestTarget,
    request: HttpRequest,
    options: HttpDialOptions,
  ) => Promise<Response>;
  // Per-request indirection for the runtime-native fetch sentinel.
  runDirectFetch: Fetcher;
  // Runtime-agnostic raw TCP + userspace-TLS request runner.
  runDirectConnect: (
    target: ProxyRequestTarget,
    request: HttpRequest,
    options: HttpDialOptions,
  ) => Promise<Response>;
  contentDecoders?: () => HttpContentDecoders;
}

// An unset policy defaults to raw TCP (`DIRECT_CONNECT_ID`) rather than the
// runtime's `fetch`, avoiding Cloudflare's 120s Proxy Read Timeout and Node
// undici's 300s `bodyTimeout` on quiet thinking streams
// (https://github.com/Menci/Floway/pull/221).
//   https://developers.cloudflare.com/cache/how-to/cache-rules/settings/#proxy-read-timeout-enterprise-only
//   https://github.com/nodejs/undici/blob/7392d6f9f565e550e9047458c275ae77aeaefbb9/docs/docs/api/Client.md?plain=1#L20
export const createFetcher = (input: CreateFetcherInput): Fetcher => {
  const plan = resolveFallbackPlan(input.fallbackList, input.runtimeLocation);
  const hasDialTransport = plan.list.some(id => id !== DIRECT_FETCH_ID);
  const directFetchBeforeDialTransport = hasDialTransport
    && plan.hasDirectFetch
    && plan.list.indexOf(DIRECT_FETCH_ID) < plan.list.length - 1;

  return async (url, init: FetchInit) => {
    // Reject streaming bodies upfront whenever any dial transport is in play:
    // the two-pass dial can replay a request and a bare ReadableStream is single-shot.
    if (hasDialTransport && init.body instanceof ReadableStream) {
      throw new Error('streaming request bodies are not replayable through direct-connect or proxy transports');
    }

    const request = createReplayableRequest(url, init);
    // If direct-fetch precedes any dial transport, materialize native bodies
    // up front so runtime fetch cannot consume them before a proxy fallback.
    if (directFetchBeforeDialTransport) await request.prepared();

    return await runTwoPassDial(input, plan, request.signal, {
      runDirectFetch: async () =>
        await runUpstreamTransport(() => input.runDirectFetch(url, request.fetchInit()), request.signal),
      runDirectConnect: async socketDial => {
        const prepared = await request.prepared();
        const options: HttpDialOptions = {
          socketDial,
          signal: request.signal,
          contentDecoders: input.contentDecoders?.(),
        };
        return await runUpstreamTransport(
          () => input.runDirectConnect(prepared.target, prepared.request, options),
          request.signal,
        );
      },
      runProxied: async (entry, socketDial) => {
        const prepared = await request.prepared();
        const options: HttpDialOptions = {
          socketDial,
          contentDecoders: input.contentDecoders?.(),
          signal: request.signal,
        };
        if (entry.dialTimeoutMs !== null) options.dialTimeoutMs = entry.dialTimeoutMs;
        return await runUpstreamTransport(
          () => input.runProxied(entry.config, prepared.target, prepared.request, options),
          request.signal,
        );
      },
    });
  };
};
