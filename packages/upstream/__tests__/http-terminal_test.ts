import { expect, it } from 'vitest';

import { httpTerminal } from '../src/http-terminal.ts';
import { upstreamFactsFor, type UpstreamModelSnapshot, type UpstreamOutcome, type UpstreamPayload, type UpstreamServices, type UpstreamSnapshot } from '../src/pipeline-facts.ts';
import { HttpTransportError, type Fetcher, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required, secret } from '@floway-dev/pipeline';
import { createTestUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/test-utils';

const space = upstreamFactsFor<'openaiEmbeddings'>();

const makeEntry = () => asEntry(space.compose('test.http-terminal', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.body': required<Uint8Array | null>(),
    upstream: required<UpstreamSnapshot>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    'http.error': optional<HttpStreamError>(),
  },
  stages: [],
  ending: httpTerminal,
}));

const entry = makeEntry();

const createHost = (signal = new AbortController().signal) => {
  const background: Promise<unknown>[] = [];
  const host = createHostScope({ signal, waitUntil: work => { background.push(work); } });
  return { host, background };
};

it('resolves fetcher asynchronously from upstream snapshot, unwraps Secret headers, and streams response bytes', async () => {
  const upstream = stubUpstreamSnapshot({
    id: 'upstream-async',
    proxyFallbackList: [{ id: 'proxy-1', colos: ['SJC'] }],
  });
  let receivedUpstream: UpstreamSnapshot | undefined;
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedHeaders: unknown;
  let capturedBody: unknown;

  const services: UpstreamServices = {
    async fetcher(snapshot) {
      await Promise.resolve();
      receivedUpstream = snapshot;
      return async (url, init) => {
        capturedUrl = url;
        capturedMethod = init.method ?? '';
        capturedHeaders = init.headers;
        capturedBody = init.body;
        return Object.assign(new Response('{"ok":true}', { status: 201, statusText: 'Created' }), {
          headerLines: [['content-type', 'application/json'], ['x-dup', '1'], ['x-dup', '2']] as const,
        });
      };
    },
  };

  const bodyBytes = new TextEncoder().encode('{"input":"hi"}');
  const { host, background } = createHost();
  const call = host.run(entry, {
    'http.url': 'https://upstream.test/v1/embeddings',
    'http.method': 'POST',
    'http.headers': [
      ['authorization', secret('Bearer super-secret')],
      ['x-custom', 'plain-value'],
    ],
    'http.body': bodyBytes,
    upstream,
  }, { services });

  const answer = await call;
  expect(receivedUpstream).toEqual(upstream);
  expect(capturedUrl).toBe('https://upstream.test/v1/embeddings');
  expect(capturedMethod).toBe('POST');
  expect(capturedHeaders).toEqual([
    ['authorization', 'Bearer super-secret'],
    ['x-custom', 'plain-value'],
  ]);
  expect(capturedBody).toEqual(bodyBytes);
  expect(answer['http.error']).toBeUndefined();
  const response = answer.http;
  expect(response).not.toBeNull();
  if (response === null) throw new Error('Expected HTTP response');
  const body = response.body;
  if (body === null || body instanceof Uint8Array) throw new Error('Expected a managed stream body');
  expect(response.status).toBe(201);
  expect(response.statusText).toBe('Created');
  expect(response.headers).toEqual([['content-type', 'application/json'], ['x-dup', '1'], ['x-dup', '2']]);
  expect(typeof response.startedAt).toBe('number');

  const chunks: Uint8Array[] = [];
  for await (const frame of host.read(body)) {
    if (!frame.ok) throw new Error('Expected ok byte frame');
    chunks.push(frame.value);
  }
  expect(new TextDecoder().decode(Buffer.concat(chunks))).toBe('{"ok":true}');

  host.discard(call);
  host.close();
  await Promise.all(background);
});

it('returns body: null when upstream response has no body', async () => {
  const services = createTestUpstreamServices(async () => new Response(null, { status: 204, statusText: 'No Content' }));
  const { host, background } = createHost();
  const call = host.run(entry, {
    'http.url': 'https://upstream.test/empty',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': null,
    upstream: stubUpstreamSnapshot(),
  }, { services });

  const answer = await call;
  expect(answer.http).toMatchObject({ status: 204, statusText: 'No Content', body: null });
  expect(answer['http.error']).toBeUndefined();

  host.discard(call);
  host.close();
  await Promise.all(background);
});

it('returns http: null and http.error on pre-header transport error and abort', async () => {
  const failure = new HttpTransportError(new Error('connection refused'));
  const { host: transportHost } = createHost();
  const transportCall = transportHost.run(entry, {
    'http.url': 'https://upstream.test/fail',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': null,
    upstream: stubUpstreamSnapshot(),
  }, {
    services: createTestUpstreamServices(async () => { throw failure; }),
  });
  expect(await transportCall).toEqual({
    http: null,
    'http.error': { kind: 'transport', cause: failure },
  });
  transportHost.discard(transportCall);
  transportHost.close();

  const abortReason = new Error('client disconnected');
  const controller = new AbortController();
  controller.abort(abortReason);
  let fetcherCalled = false;
  const { host: abortHost } = createHost(controller.signal);
  const abortCall = abortHost.run(entry, {
    'http.url': 'https://upstream.test/aborted',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': null,
    upstream: stubUpstreamSnapshot(),
  }, {
    services: {
      fetcher: async () => {
        fetcherCalled = true;
        throw new Error('should not be called');
      },
    },
  });
  expect(await abortCall).toEqual({
    http: null,
    'http.error': { kind: 'abort', cause: abortReason },
  });
  expect(fetcherCalled).toBe(false);
  abortHost.discard(abortCall);
  abortHost.close();
});

it('propagates unexpected fetch errors by identity as a panic and rejects unconsumed http.error at compose time', async () => {
  const bug = new TypeError('unexpected fetcher bug');
  const { host } = createHost();
  const fetcher: Fetcher = async () => { throw bug; };
  await expect(host.run(entry, {
    'http.url': 'https://upstream.test/bug',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': null,
    upstream: stubUpstreamSnapshot(),
  }, {
    services: createTestUpstreamServices(fetcher),
  })).rejects.toBe(bug);
  host.close();

  expect(() => space.compose('test.leaky-http', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.body': required<Uint8Array | null>(),
      upstream: required<UpstreamSnapshot>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
    },
    stages: [],
    ending: httpTerminal,
  })).toThrow('test.leaky-http exit disagrees with the stages on "http.error"');

  // Verify httpTerminal composes directly inside an operation pipeline without extra space plumbing.
  const dial = space.defineStage({
    name: 'test.dial',
    through: {
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
        },
        provides: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.body': required<Uint8Array | null>(),
        },
        consumes: [],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          'http.error': optional<HttpStreamError>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        },
        consumes: ['http.error'],
      },
    },
    async execute(facts, scope) {
      const { 'http.error': _, ...back } = await scope.next({
        ...facts,
        'http.url': 'https://upstream.test/v1/embeddings',
        'http.method': 'POST',
        'http.body': null,
      });
      return { ...back, http: back.http === null ? null : { ...back.http, body: null }, outcome: { kind: 'result', result: {} } };
    },
  });
  const composed = space.compose('test.dial-and-http', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    },
    stages: [dial],
    ending: httpTerminal,
  });
  expect(composed.name).toBe('test.dial-and-http');
});
