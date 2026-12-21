import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';

import { afterEach, test } from 'vitest';

import type { CustomIngressHeaderRule } from '../src/config.ts';
import { customUpstreamRegistration } from '../src/registration.ts';
import {
  directFetcher,
  fetchOnStream,
  type DuplexStream,
  type Fetcher,
  type FetchInit,
  type HttpRequest,
} from '@floway-dev/http';
import { isStream, type HostScope, type HttpHeaders } from '@floway-dev/pipeline';
import { assertEquals, assertExists, jsonResponse, runPipeline, sseResponse } from '@floway-dev/test-utils';
import { parseRerankRequest } from '@floway-dev/translate/rerank';
import type { OperationResponse, ProtocolOp, UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream';
import {
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
  type UpstreamPipelineRequest,
} from '@floway-dev/upstream/testing';

// Both Node egress paths end in a byte serializer of their own — undici for
// `direct_fetch`, our own writer in `@floway-dev/http` for `direct_connect` —
// so the field lines a repeated rule actually produces are asserted against a
// real socket rather than against a Headers object.

const BYTE_RULES: CustomIngressHeaderRule[] = [
  { key: 'x-passthrough', value: null },
  { key: 'x-route', value: null },
  { key: 'x-route', value: 'appended' },
  { key: 'x-configured', value: 'first' },
  { key: 'x-configured', value: 'second' },
];

const openDuplexSocket = (host: string, port: number): Promise<DuplexStream> => new Promise((resolve, reject) => {
  const socket: Socket = connect({ host, port });
  socket.once('error', reject);
  socket.once('connect', () => {
    socket.removeListener('error', reject);
    resolve({
      readable: new ReadableStream<Uint8Array>({
        start: controller => {
          socket.on('data', chunk => {
            if (typeof chunk === 'string') {
              controller.error(new TypeError('Expected binary chunk from raw socket'));
              socket.destroy();
              return;
            }
            controller.enqueue(new Uint8Array(chunk));
          });
          socket.on('end', () => controller.close());
          socket.on('error', error => controller.error(error));
        },
        cancel: () => { socket.destroy(); },
      }),
      writable: new WritableStream<Uint8Array>({
        write: chunk => new Promise((written, failed) => {
          socket.write(chunk, error => error ? failed(error) : written());
        }),
        close: () => { socket.end(); },
        abort: () => { socket.destroy(); },
      }),
    });
  });
});

const extractHeaderLines = (input: FetchInit['headers']): [string, string][] => {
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

const directConnectFetcher: Fetcher = async (url, init) => {
  const parsed = new URL(url);
  const port = parsed.port ? Number(parsed.port) : 80;
  const headers = extractHeaderLines(init.headers);
  if (!headers.some(([name]) => name.toLowerCase() === 'host')) {
    headers.unshift(['Host', parsed.host]);
  }
  const rawBody = init.body;
  let body: HttpRequest['body'];
  if (typeof rawBody === 'string') {
    body = new TextEncoder().encode(rawBody);
  } else if (rawBody instanceof Uint8Array) {
    body = rawBody;
  } else if (rawBody instanceof ArrayBuffer) {
    body = new Uint8Array(rawBody);
  }
  const stream = await openDuplexSocket(parsed.hostname, port);
  return await fetchOnStream(stream, {
    method: init.method ?? 'GET',
    path: `${parsed.pathname}${parsed.search}`,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
};

let server: Server | undefined;

const startUpstream = async (): Promise<{ origin: string; received: () => IncomingMessage }> => {
  let request: IncomingMessage | undefined;
  server = createServer((incoming, response) => {
    request = incoming;
    incoming.resume();
    incoming.on('end', () => {
      const body = JSON.stringify({
        object: 'list',
        model: 'embedding-model',
        data: [{ object: 'embedding', index: 0, embedding: [0.1] }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      });
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-length': new TextEncoder().encode(body).byteLength,
      });
      response.end(body);
    });
  });
  await new Promise<void>(listening => server!.listen(0, '127.0.0.1', listening));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    received: () => {
      assertExists(request);
      return request;
    },
  };
};

afterEach(async () => {
  if (!server) return;
  const closing = server;
  server = undefined;
  await new Promise<void>(closed => closing.close(() => closed()));
});

// `req.rawHeaders` is the flat wire order, so a name that arrived on two field
// lines shows up twice here — the property a combined Headers object cannot
// express.
const fieldLines = (request: IncomingMessage, name: string): string[] => {
  const lines: string[] = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index].toLowerCase() === name) lines.push(request.rawHeaders[index + 1]);
  }
  return lines;
};

const inboundHeadersFromClient = (): HttpHeaders => {
  // Inbound HTTP requests turn repeated client headers into a Fetch `Headers`
  // before entering the pipeline, merging repeated values under one entry.
  const headers = new Headers();
  headers.append('x-passthrough', 'kept-a');
  headers.append('x-passthrough', 'kept-b');
  headers.append('x-route', 'client-a');
  headers.append('x-route', 'client-b');
  headers.set('x-configured', 'client-copy');
  headers.set('x-dropped', 'gone');
  return [...headers.entries()];
};

const customSnapshot = (origin: string, ingressHeadersRules: CustomIngressHeaderRule[]): UpstreamSnapshot =>
  stubUpstreamSnapshot({
    id: 'up_bytes',
    kind: 'custom',
    config: {
      baseUrl: origin,
      apiKey: 'sk-custom',
      endpoints: {},
      ingressHeadersRules,
      modelsFetch: { enabled: false, authStyle: 'bearer' },
    },
  });

// A rule set that sends a name several times reaches the wire as several
// field lines wherever the transport can express them: our own socket writer
// does, and so does workerd's `fetch`, which keeps a repeated name as a list
// and emits one line per value. Node's `fetch` cannot — undici concatenates
// inside `Headers.append`, before any transport sees the request — so an
// operator who selects `direct_fetch` on Node gets the combined form, which
// RFC 9110 §5.3 makes the same field value.
// https://github.com/cloudflare/workerd/blob/5165b467ef2a5df54768cb5f18f33b2916e58fa7/src/workerd/api/headers.c%2B%2B#L398-L440
// https://github.com/nodejs/undici/blob/v8.3.0/lib/web/fetch/headers.js#L236-L258
//
// The client's own repeated values arrive already combined: both runtimes
// merge a repeated name when the inbound request is turned into a `Headers`,
// so passthrough contributes one value however many lines the client sent.
const EXPECTED: Record<'direct_fetch' | 'direct_connect', Record<string, string[]>> = {
  direct_connect: {
    'x-passthrough': ['kept-a, kept-b'],
    'x-route': ['client-a, client-b', 'appended'],
    'x-configured': ['first', 'second'],
    'x-dropped': [],
  },
  direct_fetch: {
    'x-passthrough': ['kept-a, kept-b'],
    'x-route': ['client-a, client-b, appended'],
    'x-configured': ['first, second'],
    'x-dropped': [],
  },
};

const TRANSPORTS: Array<{ name: 'direct_fetch' | 'direct_connect'; fetcher: Fetcher }> = [
  { name: 'direct_fetch', fetcher: directFetcher },
  { name: 'direct_connect', fetcher: directConnectFetcher },
];

for (const transport of TRANSPORTS) {
  test(`${transport.name} puts every configured value on the wire`, async () => {
    const upstream = await startUpstream();
    const result = await runPipeline(
      customUpstreamRegistration.pipelines.openaiEmbeddings!,
      {
        'inbound.http.headers': inboundHeadersFromClient(),
        upstream: customSnapshot(upstream.origin, BYTE_RULES),
        model: stubUpstreamModel({
          id: 'embedding-model',
          upstreamModelId: 'embedding-model',
          kind: 'embedding',
          endpoints: { openaiEmbeddings: {} },
        }),
        payload: { input: 'hi' },
      },
      stubUpstreamServices({ http: { fetcher: () => transport.fetcher } }),
    );

    assertEquals(result.response.response.ok, true);
    const request = upstream.received();
    const expected = EXPECTED[transport.name];
    for (const [name, lines] of Object.entries(expected)) {
      assertEquals(fieldLines(request, name), lines);
    }
  });
}

// Multi-protocol rule enforcement: operator-only rules replace client values,
// passthrough + fixed rules append, and unconfigured client headers are dropped.
const MULTI_PROTOCOL_RULES: CustomIngressHeaderRule[] = [
  { key: 'x-route', value: null },
  { key: 'x-route', value: 'appended' },
  { key: 'x-configured', value: 'first' },
  { key: 'x-configured', value: 'second' },
];

const drainStream = async <Op extends ProtocolOp>(res: OperationResponse<Op>, host: HostScope) => {
  if (res.response.ok && isStream(res.response.value.body)) {
    for await (const _item of host.open(res.response.value.body)) { /* drain */ }
  }
};

interface ProtocolRuleCase {
  name: string;
  upstreamPath: string;
  run: (snapshot: UpstreamSnapshot, inbound: HttpHeaders, fetcher: Fetcher) => Promise<boolean>;
}

const buildModel = (overrides: Partial<UpstreamModel>): UpstreamModel => stubUpstreamModel(overrides);

const runTypedPipeline = async <Op extends ProtocolOp>(
  op: Op,
  req: UpstreamPipelineRequest<Op>,
  fetcher: Fetcher,
): Promise<boolean> => {
  const result = await runPipeline(
    customUpstreamRegistration.pipelines[op]!,
    req,
    stubUpstreamServices({ http: { fetcher: () => fetcher } }),
    { onResponse: drainStream },
  );
  return result.response.response.ok;
};

const PROTOCOL_CASES: ProtocolRuleCase[] = [
  {
    name: 'openaiChatCompletions replaces client x-configured, appends x-route, and drops unconfigured headers',
    upstreamPath: '/v1/chat/completions',
    run: (upstream, inbound, fetcher) => runTypedPipeline('openaiChatCompletions', {
      'inbound.http.headers': inbound,
      upstream,
      model: buildModel({ id: 'chat-model', upstreamModelId: 'chat-model', endpoints: { openaiChatCompletions: {} } }),
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    }, fetcher),
  },
  {
    name: 'anthropicMessages replaces client x-configured, appends x-route, and drops unconfigured headers',
    upstreamPath: '/v1/messages',
    run: (upstream, inbound, fetcher) => runTypedPipeline('anthropicMessages', {
      'inbound.http.headers': inbound,
      upstream,
      model: buildModel({ id: 'messages-model', upstreamModelId: 'messages-model', endpoints: { anthropicMessages: {} } }),
      payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
      anthropicBeta: [],
    }, fetcher),
  },
  {
    name: 'anthropicMessagesCountTokens replaces client x-configured, appends x-route, and drops unconfigured headers',
    upstreamPath: '/v1/messages/count_tokens',
    run: (upstream, inbound, fetcher) => runTypedPipeline('anthropicMessagesCountTokens', {
      'inbound.http.headers': inbound,
      upstream,
      model: buildModel({ id: 'messages-model', upstreamModelId: 'messages-model', endpoints: { anthropicMessages: {} } }),
      payload: { max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
      anthropicBeta: [],
    }, fetcher),
  },
  {
    name: 'openaiResponses replaces client x-configured, appends x-route, and drops unconfigured headers',
    upstreamPath: '/v1/responses',
    run: (upstream, inbound, fetcher) => runTypedPipeline('openaiResponses', {
      'inbound.http.headers': inbound,
      upstream,
      model: buildModel({ id: 'responses-model', upstreamModelId: 'responses-model', endpoints: { openaiResponses: {} } }),
      payload: { input: [] },
      action: 'generate',
    }, fetcher),
  },
  {
    name: 'geminiGenerateContent replaces client x-configured, appends x-route, and drops unconfigured headers',
    upstreamPath: '/v1beta/models/gemini-model:streamGenerateContent',
    run: (upstream, inbound, fetcher) => runTypedPipeline('geminiGenerateContent', {
      'inbound.http.headers': inbound,
      upstream,
      model: buildModel({ id: 'gemini-model', upstreamModelId: 'gemini-model', endpoints: { geminiGenerateContent: {} } }),
      payload: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    }, fetcher),
  },
  {
    name: 'openaiEmbeddings replaces client x-configured, appends x-route, and drops unconfigured headers',
    upstreamPath: '/v1/embeddings',
    run: (upstream, inbound, fetcher) => runTypedPipeline('openaiEmbeddings', {
      'inbound.http.headers': inbound,
      upstream,
      model: buildModel({ id: 'embedding-model', upstreamModelId: 'embedding-model', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }),
      payload: { input: 'hi' },
    }, fetcher),
  },
  {
    name: 'rerank replaces client x-configured, appends x-route, and drops unconfigured headers',
    upstreamPath: '/v2/rerank',
    run: (upstream, inbound, fetcher) => runTypedPipeline('rerank', {
      'inbound.http.headers': inbound,
      upstream,
      model: buildModel({
        id: 'rerank-model',
        upstreamModelId: 'rerank-model',
        kind: 'rerank',
        endpoints: { rerank: {} },
        rerankTarget: { protocol: 'cohere-v2' },
      }),
      payload: parseRerankRequest('cohere-v1', { model: 'rerank-model', query: 'q', documents: ['one'] }).request,
    }, fetcher),
  },
];

const PROTOCOL_RESPONSES: Record<string, () => Response> = {
  '/v1/chat/completions': () => sseResponse('data: [DONE]\n\n'),
  '/v1/messages': () => sseResponse('event: message_stop\ndata: {"type":"message_stop"}\n\n'),
  '/v1/messages/count_tokens': () => jsonResponse({ input_tokens: 1 }),
  '/v1/responses': () => sseResponse('event: response.completed\ndata: {"type":"response.completed","sequence_number":0,"response":{"id":"r","object":"response","created_at":1,"status":"completed","model":"responses-model","output":[]}}\n\n'),
  '/v1beta/models/gemini-model:streamGenerateContent': () => sseResponse('data: {"candidates":[{"finishReason":"STOP"}]}\n\n'),
  '/v1/embeddings': () => jsonResponse({
    object: 'list',
    model: 'embedding-model',
    data: [{ object: 'embedding', index: 0, embedding: [0.1] }],
    usage: { prompt_tokens: 1, total_tokens: 1 },
  }),
  '/v2/rerank': () => jsonResponse({ results: [{ index: 0, relevance_score: 1 }] }),
};

for (const protocolCase of PROTOCOL_CASES) {
  test(protocolCase.name, async () => {
    const snapshot = customSnapshot('https://custom.example.com', MULTI_PROTOCOL_RULES);
    let observedPath: string | undefined;
    let observedHeaders: Headers | undefined;

    const fetcher: Fetcher = async (url, init) => {
      observedPath = new URL(url).pathname;
      observedHeaders = new Headers(init.headers);
      return PROTOCOL_RESPONSES[observedPath]!();
    };

    const ok = await protocolCase.run(snapshot, inboundHeadersFromClient(), fetcher);

    assertEquals(ok, true);
    assertEquals(observedPath, protocolCase.upstreamPath);
    assertExists(observedHeaders);
    assertEquals(observedHeaders.get('x-route'), 'client-a, client-b, appended');
    assertEquals(observedHeaders.get('x-configured'), 'first, second');
    assertEquals(observedHeaders.get('x-dropped'), null);
  });
}
