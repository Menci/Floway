import type { ProxyEntry } from './proxy-catalog.ts';
import { DIRECT_CONNECT_ID, DIRECT_FETCH_ID, entryMatchesColo, isDirectFallbackId } from '../repo/proxy-fallback-list.ts';
import type { Repo } from '../repo/types.ts';
import type { HttpContentDecoders, HttpRequest } from '@floway-dev/http';
import { normalizeDialHost, type SocketDial } from '@floway-dev/platform';
import { ProxyDialError, type ProxyConfig, type ProxyRequestTarget, type RunDirectConnectRequestOptions, type RunProxiedRequestOptions } from '@floway-dev/proxy';
import type { Fetcher, FetchInit, ProxyFallbackEntry } from '@floway-dev/upstream';

export interface CreateFetcherInput {
  repo: Pick<Repo, 'proxyBackoffs'>;
  // Backoff rows belong to a persisted (proxy, upstream) pair. Null marks a
  // fetcher with no saved policy behind it, such as an edit-form probe, which
  // neither consults nor records backoff state.
  upstreamId: string | null;
  fallbackList: ProxyFallbackEntry[];
  proxyById: Map<string, ProxyEntry>;
  // Location tag the request landed in, used to apply each entry's optional
  // `colos` whitelist via `entryMatchesColo`. Null is reserved for platform
  // events that expose no colo.
  runtimeLocation: string | null;
  runProxied: (
    config: ProxyConfig,
    target: ProxyRequestTarget,
    request: HttpRequest,
    options: RunProxiedRequestOptions,
  ) => Promise<Response>;
  runDirectFetch: Fetcher;
  runDirectConnect: (
    target: ProxyRequestTarget,
    request: HttpRequest,
    options: RunDirectConnectRequestOptions,
  ) => Promise<Response>;
  socketDial: () => SocketDial;
  contentDecoders?: () => HttpContentDecoders;
}

interface PreparedDialTarget {
  readonly target: ProxyRequestTarget;
  readonly request: HttpRequest;
}

class DialRequestState {
  readonly signal: AbortSignal | undefined;
  private fetch: FetchInit;
  private preparedTarget: PreparedDialTarget | undefined;
  private rebuildFetchBody = false;

  constructor(
    private readonly url: string,
    init: FetchInit,
  ) {
    this.signal = init.signal ?? undefined;
    this.fetch = init;
  }

  fetchInit(): FetchInit {
    if (this.rebuildFetchBody) {
      this.fetch = rebuildFetchInitFromPrepared(this.fetch, this.preparedTarget!);
      this.rebuildFetchBody = false;
    }
    return this.fetch;
  }

  async prepared(): Promise<PreparedDialTarget> {
    if (this.preparedTarget !== undefined) return this.preparedTarget;
    this.preparedTarget = await buildPreparedDialTarget(this.url, this.fetch);
    // Once bytes exist, release the original BodyInit for the duration of the
    // upstream call; a later direct-fetch fallback rebuilds an owned Uint8Array
    // copy lazily.
    this.fetch = { ...this.fetch, body: null };
    this.rebuildFetchBody = true;
    return this.preparedTarget;
  }
}

const rebuildFetchInitFromPrepared = (original: FetchInit, prepared: PreparedDialTarget): FetchInit => {
  const headers = new Headers(original.headers);
  const targetCt = prepared.request.headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  if (targetCt !== undefined && !headers.has('content-type')) {
    headers.set('content-type', targetCt);
  }
  let body: Uint8Array<ArrayBuffer> | null = null;
  const preparedBody = prepared.request.body;
  if (preparedBody !== undefined) {
    const owned = new Uint8Array(preparedBody.byteLength);
    owned.set(preparedBody);
    body = owned;
  }
  return {
    ...original,
    headers,
    body,
  };
};

const extractHeaders = (input: HeadersInit | undefined): [string, string][] => {
  if (!input) return [];
  if (input instanceof Headers) {
    const out: [string, string][] = [];
    input.forEach((value, key) => { out.push([key.toLowerCase(), value]); });
    return out;
  }
  if (Array.isArray(input)) return input.map(([key, value]) => [key.toLowerCase(), value]);
  return Object.entries(input).map(([key, value]) => [key.toLowerCase(), value]);
};

interface PreparedBody {
  readonly body: Uint8Array;
  readonly contentType?: string;
}

const prepareBody = async (body: FetchInit['body']): Promise<PreparedBody | undefined> => {
  if (body == null) return undefined;
  if (typeof body === 'string') return { body: new TextEncoder().encode(body) };
  if (body instanceof Uint8Array) return { body };
  if (body instanceof ArrayBuffer) return { body: new Uint8Array(body) };
  if (ArrayBuffer.isView(body)) return { body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength) };
  if (body instanceof Blob) return { body: new Uint8Array(await body.arrayBuffer()) };
  if (body instanceof FormData || body instanceof URLSearchParams) {
    const req = new Request('https://internal/', { method: 'POST', body });
    const buffer = new Uint8Array(await req.arrayBuffer());
    const contentType = req.headers.get('content-type');
    return { body: buffer, ...(contentType === null ? {} : { contentType }) };
  }
  throw new Error('unsupported BodyInit shape for dial request');
};

const buildPreparedDialTarget = async (url: string, init: FetchInit): Promise<PreparedDialTarget> => {
  const parsed = new URL(url);
  const preparedBody = await prepareBody(init.body);
  const headers = extractHeaders(init.headers);
  if (preparedBody?.contentType !== undefined && !headers.some(([name]) => name === 'content-type')) {
    headers.push(['content-type', preparedBody.contentType]);
  }
  const target: ProxyRequestTarget = {
    host: normalizeDialHost(parsed.hostname),
    port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
    tls: parsed.protocol === 'https:',
  };
  const request: HttpRequest = {
    method: init.method ?? 'GET',
    path: `${parsed.pathname}${parsed.search}`,
    headers,
    ...(preparedBody === undefined ? {} : { body: preparedBody.body }),
  };
  return { target, request };
};

// Two-pass dial strategy. Pass 1 skips proxies with an active backoff row for
// (proxy, upstream). Pass 2 attempts only the entries skipped in pass 1 so we
// still probe recovery and serve traffic when every proxy is backed off,
// without double-counting failures from pass 1.
export const createFetcher = (input: CreateFetcherInput): Fetcher => {
  // Unset policy defaults to raw TCP (`direct_connect`) rather than runtime
  // `fetch`, because Cloudflare's Proxy Read Timeout (120s) and Node/undici's
  // `bodyTimeout` (300s) terminate quiet streaming responses mid-reasoning.
  //   https://developers.cloudflare.com/cache/how-to/cache-rules/settings/#proxy-read-timeout-enterprise-only
  //   https://github.com/nodejs/undici/blob/7392d6f9f565e550e9047458c275ae77aeaefbb9/docs/docs/api/Client.md?plain=1#L20
  const matched = input.fallbackList.filter(entry => entryMatchesColo(entry, input.runtimeLocation));
  const list = matched.length > 0 ? matched.map(entry => entry.id) : [DIRECT_CONNECT_ID];
  const hasDialTransport = list.some(id => id !== DIRECT_FETCH_ID);
  const hasDirectFetch = list.includes(DIRECT_FETCH_ID);
  const directFetchBeforeDialTransport = hasDialTransport
    && hasDirectFetch
    && list.indexOf(DIRECT_FETCH_ID) < list.length - 1;
  return (url, init: FetchInit) => {
    if (hasDialTransport && init.body instanceof ReadableStream) {
      return Promise.reject(new Error('streaming request bodies are not replayable through direct-connect or proxy transports'));
    }
    return runFallbacks(input, list, url, new DialRequestState(url, init), directFetchBeforeDialTransport, hasDirectFetch);
  };
};

const runFallbacks = async (
  input: CreateFetcherInput,
  list: readonly string[],
  url: string,
  request: DialRequestState,
  directFetchBeforeDialTransport: boolean,
  hasDirectFetch: boolean,
): Promise<Response> => {
  if (request.signal?.aborted) {
    throw request.signal.reason ?? new Error('Request aborted');
  }
  if (directFetchBeforeDialTransport) await request.prepared();
  const errors: unknown[] = [];

  const skip = new Set<string>();
  if (input.upstreamId !== null && list.some(id => !isDirectFallbackId(id))) {
    const active = await input.repo.proxyBackoffs.listForUpstream(input.upstreamId);
    const now = Math.floor(Date.now() / 1000);
    for (const row of active) if (row.expiresAt > now) skip.add(row.proxyId);
  }

  const triedThisCall = new Set<string>();
  for (const id of list) {
    if (skip.has(id)) continue;
    if (request.signal?.aborted) throw request.signal.reason ?? new Error('Request aborted');
    triedThisCall.add(id);
    const result = await tryOne(id, input, request, url, errors, hasDirectFetch);
    if (result) return result;
  }

  for (const id of list) {
    if (triedThisCall.has(id)) continue;
    if (request.signal?.aborted) throw request.signal.reason ?? new Error('Request aborted');
    const result = await tryOne(id, input, request, url, errors, hasDirectFetch);
    if (result) return result;
  }

  if (errors.length === 1) throw errors[0];
  throw new AggregateError(errors, 'all proxies failed at the dial layer');
};

const tryOne = async (
  id: string,
  input: CreateFetcherInput,
  request: DialRequestState,
  url: string,
  errors: unknown[],
  hasDirectFetch: boolean,
): Promise<Response | null> => {
  const { upstreamId } = input;
  let directSocketDial: SocketDial | undefined;
  try {
    if (id === DIRECT_FETCH_ID) {
      return await input.runDirectFetch(url, request.fetchInit());
    }
    if (id === DIRECT_CONNECT_ID) {
      const prepared = await request.prepared();
      const socketDial = input.socketDial();
      directSocketDial = socketDial;
      const options = { socketDial, signal: request.signal, contentDecoders: input.contentDecoders?.() };
      return await input.runDirectConnect(prepared.target, prepared.request, options);
    }
    const config = input.proxyById.get(id);
    if (!config) {
      errors.push(new ProxyDialError(`unknown proxy id in fallback list: ${id}`, 'config'));
      return null;
    }
    const prepared = await request.prepared();
    const options: RunProxiedRequestOptions = {
      socketDial: input.socketDial(),
      contentDecoders: input.contentDecoders?.(),
      signal: request.signal,
    };
    if (config.dialTimeoutMs !== null) options.dialTimeoutMs = config.dialTimeoutMs;
    const response = await input.runProxied(config.config, prepared.target, prepared.request, options);
    if (upstreamId !== null) {
      try {
        await input.repo.proxyBackoffs.recordDialSuccess(id, upstreamId);
      } catch (recordErr) {
        console.warn(`failed to clear proxy backoff for ${id}/${upstreamId}:`, recordErr);
      }
    }
    return response;
  } catch (err) {
    if (request.signal?.aborted) {
      throw err;
    }
    if (id === DIRECT_FETCH_ID) {
      errors.push(err);
      return null;
    }
    if (id === DIRECT_CONNECT_ID) {
      if (err instanceof ProxyDialError) {
        if (!hasDirectFetch && err.stage === 'tcp-connect' && directSocketDial?.shouldConnectErrorFallbackToFetch?.(err.cause)) {
          return await input.runDirectFetch(url, request.fetchInit());
        }
        errors.push(err);
        return null;
      }
      throw err;
    }
    if (err instanceof ProxyDialError) {
      errors.push(err);
      if (upstreamId !== null) {
        try {
          await input.repo.proxyBackoffs.recordDialFailure(id, upstreamId, `[${err.stage}] ${err.message}`);
        } catch (recordErr) {
          console.warn(`failed to persist proxy backoff for ${id}/${upstreamId}:`, recordErr);
        }
      }
      return null;
    }
    throw err;
  }
};
