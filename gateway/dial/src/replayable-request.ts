import { isReplayableBody, type FetchInit, type HttpRequest, type ReplayableBody } from '@floway-dev/http';
import { normalizeDialHost } from '@floway-dev/platform';
import type { ProxyRequestTarget } from '@floway-dev/proxy';

interface PreparedRequest {
  target: ProxyRequestTarget;
  request: HttpRequest;
}

export interface ReplayableRequest {
  readonly signal: AbortSignal | undefined;
  fetchInit(): FetchInit;
  prepared(): Promise<PreparedRequest>;
}

class ReplayableRequestOwner implements ReplayableRequest {
  readonly signal: AbortSignal | undefined;
  private fetch: FetchInit;
  private preparedRequest: PreparedRequest | undefined;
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
      this.fetch = rebuildInitFromPrepared(this.fetch, this.preparedRequest!);
      this.rebuildFetchBody = false;
    }
    return this.fetch;
  }

  async prepared(): Promise<PreparedRequest> {
    if (this.preparedRequest !== undefined) return this.preparedRequest;
    this.preparedRequest = await buildPreparedRequest(this.url, this.fetch);
    // Once bytes exist, the original BodyInit must not remain captured for the
    // duration of the upstream request. A later direct-fetch fallback rebuilds its
    // owned byte body lazily, so a successful proxy does not retain a second
    // full buffer merely because `direct_fetch` appears later in the list.
    this.fetch = { ...this.fetch, body: null };
    this.rebuildFetchBody = true;
    return this.preparedRequest;
  }
}

export const createReplayableRequest = (url: string, init: FetchInit): ReplayableRequest =>
  new ReplayableRequestOwner(url, init);

const cloneHeaderLines = (input: HeadersInit | undefined): [string, string][] => {
  if (!input) return [];
  if (input instanceof Headers) {
    const out: [string, string][] = [];
    input.forEach((value, key) => { out.push([key, value]); });
    return out;
  }
  if (Array.isArray(input)) {
    return input.map(([key, value]): [string, string] => [key, value]);
  }
  return Object.entries(input).map(([key, value]): [string, string] => [key, value]);
};

const rebuildInitFromPrepared = (original: FetchInit, prepared: PreparedRequest): FetchInit => {
  // Preserve wire header lines as `[string, string][]` without passing through
  // `new Headers(...)`, which would comma-collapse repeated header names on
  // `direct_fetch` fallback.
  const headers = cloneHeaderLines(original.headers);
  const targetCt = prepared.request.headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  if (targetCt !== undefined && !headers.some(([name]) => name.toLowerCase() === 'content-type')) {
    headers.push(['content-type', targetCt]);
  }
  const preparedBody = prepared.request.body;
  let body: Uint8Array<ArrayBuffer> | ReplayableBody | null = null;
  if (preparedBody !== undefined) {
    if (isReplayableBody(preparedBody)) {
      body = preparedBody;
    } else {
      // Copy into a freshly-allocated ArrayBuffer-backed Uint8Array so the
      // BodyInit slot accepts it under TypeScript's stricter typing — and so
      // the buffer we hand to runtime fetch never aliases a backing buffer
      // that's also referenced elsewhere.
      const owned = new Uint8Array(preparedBody.byteLength);
      owned.set(preparedBody);
      body = owned;
    }
  }
  return {
    ...original,
    headers,
    body,
  };
};

const buildPreparedRequest = async (url: string, init: FetchInit): Promise<PreparedRequest> => {
  const u = new URL(url);
  const preparedBody = await prepareBody(init.body);
  const headers = extractHeaders(init.headers);
  // FormData/URLSearchParams synthesize a Content-Type with the multipart
  // boundary or the urlencoded marker. Adopt it only when the caller did not
  // pre-set Content-Type itself, so explicit overrides keep winning.
  if (preparedBody?.contentType !== undefined && !headers.some(([name]) => name === 'content-type')) {
    headers.push(['content-type', preparedBody.contentType]);
  }
  // `URL#hostname` keeps the `[…]` envelope on IPv6 literals; the
  // `DialTarget.host` contract requires the bare address. Strip the
  // brackets here at the URL→DialTarget seam so every dialer sees a
  // canonical host.
  const target: ProxyRequestTarget = {
    host: normalizeDialHost(u.hostname),
    port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
    tls: u.protocol === 'https:',
  };
  const request: HttpRequest = {
    method: init.method ?? 'GET',
    path: `${u.pathname}${u.search}`,
    headers,
    ...(preparedBody === undefined ? {} : { body: preparedBody.body }),
  };
  return { target, request };
};

// Lower-case names here so the request is canonical at the seam; the http
// package also lowercases internally, but normalizing at the boundary
// keeps the contract simple.
//
// A pair list is preserved pair by pair, which is how a caller sends a name
// twice. A `Headers` cannot express that on every runtime — undici merges a
// repeated name inside `append` — so what it yields is what its own runtime
// kept, and a caller that needs separate field lines passes the list.
// https://github.com/nodejs/undici/blob/v8.3.0/lib/web/fetch/headers.js#L236-L258
const extractHeaders = (input: HeadersInit | undefined): [string, string][] => {
  if (!input) return [];
  if (input instanceof Headers) {
    const out: [string, string][] = [];
    // Set-Cookie is the one name a Headers keeps unmerged, and forEach still
    // reports it once per value on the runtimes that implement it that way.
    input.forEach((value, key) => { out.push([key.toLowerCase(), value]); });
    return out;
  }
  if (Array.isArray(input)) return input.map(([key, value]) => [key.toLowerCase(), value]);
  return Object.entries(input).map(([key, value]) => [key.toLowerCase(), value]);
};

interface PreparedBody {
  body: NonNullable<HttpRequest['body']>;
  /** Content-Type the runtime synthesizes for FormData/URLSearchParams (with
   *  multipart boundary or urlencoded marker). undefined for shapes that
   *  carry no implicit Content-Type. */
  contentType?: string;
}

const prepareBody = async (
  body: FetchInit['body'],
): Promise<PreparedBody | undefined> => {
  if (body == null) return undefined;
  if (isReplayableBody(body)) return { body };
  if (typeof body === 'string') return { body: new TextEncoder().encode(body) };
  if (body instanceof Uint8Array) return { body };
  if (body instanceof ArrayBuffer) return { body: new Uint8Array(body) };
  if (body instanceof Blob) return { body: new Uint8Array(await body.arrayBuffer()) };
  // FormData / URLSearchParams: round-trip through Request so the runtime
  // produces a canonical multipart/url-encoded byte stream we can buffer
  // alongside the synthesized Content-Type (with boundary or charset).
  if (body instanceof FormData || body instanceof URLSearchParams) {
    const req = new Request('https://internal/', { method: 'POST', body });
    const buffer = new Uint8Array(await req.arrayBuffer());
    const contentType = req.headers.get('content-type');
    return { body: buffer, ...(contentType === null ? {} : { contentType }) };
  }
  throw new Error('unsupported BodyInit shape for dial request');
};
