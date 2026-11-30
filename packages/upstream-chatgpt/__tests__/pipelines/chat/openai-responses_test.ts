import { describe, expect, test, vi } from 'vitest';

import {
  CHATGPT_ORIGINATOR,
  CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY,
  CHATGPT_RESPONSES_LITE_HEADER,
  CHATGPT_USER_AGENT,
} from '../../../src/constants.ts';
import { openAIResponsesFacts } from '../../../src/pipelines/chat/openai-responses/lib/facts.ts';
import { openAIResponsesDial } from '../../../src/pipelines/chat/openai-responses/stages/dial.ts';
import { openAIResponsesHttp } from '../../../src/pipelines/chat/openai-responses/stages/http.ts';
import { createAuthorizeAndRetryStage } from '../../../src/pipelines/common/stages/authorize-and-retry.ts';
import { createAuthorizeStage } from '../../../src/pipelines/common/stages/authorize.ts';
import { stripHeaders } from '../../../src/pipelines/common/stages/strip-headers.ts';
import {
  CALLER_HEADERS,
  codexEvents,
  createChatGPTHarness,
  decodeBodyJson,
  decodeBodyText,
  DEFAULT_MODEL,
  DEFAULT_UPSTREAM,
  LITE_MODEL,
  responseChunk,
  runPipeline,
} from '../helpers.ts';
import { getHeader, HttpTransportError, type Fetcher, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required, type Result } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { assertResponseCanary, createResponseCanary, createTestUpstreamServices, RESPONSE_CANARY_KEY } from '@floway-dev/test-utils';
import type { ProtocolStreamError, UpstreamModelSnapshot, UpstreamOutcome, UpstreamPayload, UpstreamSnapshot } from '@floway-dev/upstream';

const defaultPayload: CanonicalOpenAIResponsesPayload = {
  model: 'published-model',
  input: [],
  instructions: 'Be brief.',
};

const readResponses = async (
  harness: ReturnType<typeof createChatGPTHarness>,
  fetcher: Fetcher,
  options: {
    payload?: CanonicalOpenAIResponsesPayload;
    headers?: HttpHeaders;
    model?: UpstreamModelSnapshot;
    signal?: AbortSignal;
  } = {},
) => {
  const events: Result<OpenAIResponsesStreamEventEx, ProtocolStreamError>[] = [];
  const { answer, detached } = await runPipeline(
    harness.pipelines.openaiResponses,
    {
      'http.headers': options.headers ?? CALLER_HEADERS,
      upstream: DEFAULT_UPSTREAM,
      model: options.model ?? DEFAULT_MODEL,
      payload: options.payload ?? defaultPayload,
    },
    fetcher,
    {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      readStream: async (outcome, host) => {
        if (outcome.kind === 'stream') {
          for await (const event of host.read(outcome.stream)) events.push(event);
        }
      },
    },
  );
  await Promise.all(detached);
  return { http: answer.http, outcome: answer.outcome, events };
};

describe('ChatGPT openaiResponses pipeline', () => {
  test('200 response with null body does NOT rewrite content-type to text/event-stream', async () => {
    const harness = createChatGPTHarness();
    const { http, outcome } = await readResponses(harness, async () => new Response(null, {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-upstream-marker': 'kept' },
    }));
    expect(http?.status).toBe(502);
    expect(getHeader(http!.headers, 'content-type')).toBe('application/json');
    expect(getHeader(http!.headers, 'x-upstream-marker')).toBe('kept');
    expect(outcome).toMatchObject({
      kind: 'error',
      source: 'upstream',
      error: { error: { type: 'api_error', message: expect.stringContaining('content-type "application/json"') } },
    });

    const missingCt = await readResponses(harness, async () => new Response(null, { status: 204 }));
    expect(missingCt.http?.status).toBe(502);
    expect(getHeader(missingCt.http!.headers, 'content-type')).toBeUndefined();
    expect(missingCt.outcome).toMatchObject({
      kind: 'error',
      source: 'upstream',
      error: { error: { type: 'api_error', message: expect.stringContaining('content-type "unknown"') } },
    });
  });

  test('Codex completion closes a still-open body, rewrites missing content-type on non-null stream, and preserves response canary', async () => {
    const harness = createChatGPTHarness();
    const cancel = vi.fn();
    const transport: Fetcher = async (url, init) => {
      expect(url).toBe('https://chatgpt.com/backend-api/codex/responses');
      const headers = new Headers(init.headers);
      expect(Object.fromEntries(headers)).toMatchObject({
        authorization: 'Bearer access',
        'chatgpt-account-id': 'account',
        'session-id': 'socket-session',
        accept: 'text/event-stream',
      });
      expect(headers.has('x-private')).toBe(false);
      expect(decodeBodyJson(init.body)).toMatchObject({
        model: DEFAULT_MODEL.id,
        store: false,
        stream: true,
        prompt_cache_key: 'socket-session',
        client_metadata: { session_id: 'socket-session', turn_id: 'caller-turn' },
      });
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(responseChunk('completed')); },
        cancel,
      }), { headers: { 'x-upstream-result': 'generation' } });
    };

    const canary = createResponseCanary(openAIResponsesFacts);
    const wrapped = canary.space.compose('test.openaiResponses.canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiResponses'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        [RESPONSE_CANARY_KEY]: optional<symbol>(),
      },
      stages: [
        stripHeaders,
        createAuthorizeStage<'openaiResponses'>(harness.service),
        openAIResponsesDial,
        createAuthorizeAndRetryStage(harness.service),
        canary.inject,
      ],
      ending: openAIResponsesHttp,
    });

    const detached: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { detached.push(work); } });
    const items: Result<OpenAIResponsesStreamEventEx, ProtocolStreamError>[] = [];
    try {
      const call = host.run(asEntry(wrapped), {
        'http.headers': CALLER_HEADERS,
        upstream: DEFAULT_UPSTREAM,
        model: DEFAULT_MODEL,
        payload: defaultPayload,
      }, { services: createTestUpstreamServices(transport) });
      const answer = await call;
      assertResponseCanary(answer, canary.token);
      expect(answer.http).toMatchObject({
        status: 200,
        body: null,
        headers: expect.arrayContaining([['content-type', 'text/event-stream']]),
      });
      expect(Object.keys(answer).filter(k => k !== RESPONSE_CANARY_KEY).sort()).toEqual(['http', 'outcome']);
      if (answer.outcome.kind !== 'stream') throw new Error('Expected Responses stream');
      expect(cancel).not.toHaveBeenCalled();
      for await (const item of host.read(answer.outcome.stream)) items.push(item);
      expect(items.at(-1)).toMatchObject({ ok: true, value: { type: 'response.completed' } });
      expect(cancel).toHaveBeenCalledOnce();
      expect(detached).toHaveLength(1);
      host.discard(call);
    } finally {
      host.close();
    }
    await Promise.all(detached);
  });

  test('body read failure before a Codex terminal remains a transport outcome', async () => {
    const harness = createChatGPTHarness();
    const cause = new HttpTransportError(new Error('peer reset'));
    let peer!: ReadableStreamDefaultController<Uint8Array>;
    const detached: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { detached.push(work); } });
    try {
      const call = host.run(asEntry(harness.pipelines.openaiResponses), {
        'http.headers': CALLER_HEADERS,
        upstream: DEFAULT_UPSTREAM,
        model: DEFAULT_MODEL,
        payload: defaultPayload,
      }, {
        services: createTestUpstreamServices(async () => new Response(new ReadableStream({
          start(controller) {
            peer = controller;
            controller.enqueue(responseChunk('created'));
          },
        }))),
      });
      const answer = await call;
      if (answer.outcome.kind !== 'stream') throw new Error('Expected Responses stream');
      const cursor = host.read(answer.outcome.stream);
      expect(await cursor.next()).toMatchObject({ value: { ok: true, value: { type: 'response.created' } } });
      peer.error(cause);
      expect(await cursor.next()).toEqual({ done: false, value: { ok: false, error: { kind: 'transport', cause } } });
      expect(await cursor.next()).toEqual({ done: true, value: undefined });
      host.discard(call);
    } finally {
      host.close();
    }
    await Promise.all(detached);
  });

  test.each([true, false])('catalog useResponsesLite=%s selects the wire format and never mutates caller payload', async useResponsesLite => {
    const harness = createChatGPTHarness();
    const selectedModel = { ...DEFAULT_MODEL, upstreamData: { useResponsesLite } };
    const tools = [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object' } }];
    const payload = {
      model: 'published-model',
      input: [{ type: 'message' as const, role: 'user' as const, content: [{ type: 'input_audio' as const, audio_url: 'data:audio/wav;base64,YQ==' }] }],
      instructions: 'Base',
      tools,
      parallel_tool_calls: true,
      reasoning: { effort: 'future_effort', context: 'current_turn' },
      text: { verbosity: 'high' as const },
      service_tier: 'ultrafast',
      tool_choice: 'auto' as const,
      client_metadata: { [CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY]: String(!useResponsesLite), retained: 'yes' },
      temperature: 0.5,
    };
    const original = structuredClone(payload);
    const generated = await readResponses(harness, async (_url, init) => {
      const body = decodeBodyJson(init.body);
      expect(new Headers(init.headers).get(CHATGPT_RESPONSES_LITE_HEADER)).toBe(useResponsesLite ? 'true' : null);
      expect(body).toMatchObject({
        model: DEFAULT_MODEL.id,
        text: payload.text,
        service_tier: 'ultrafast',
        parallel_tool_calls: !useResponsesLite,
        client_metadata: { retained: 'yes' },
        tool_choice: 'auto',
        stream: true,
        store: false,
      });
      expect(body).not.toHaveProperty('temperature');
      expect(body.client_metadata).not.toHaveProperty(CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY);
      if (useResponsesLite) {
        expect(body).not.toHaveProperty('tools');
        expect(body).not.toHaveProperty('instructions');
        expect(body).toMatchObject({ reasoning: { effort: 'future_effort', context: 'all_turns' } });
        expect(body.input).toMatchObject([
          { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace', name: 'functions', tools }] },
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Base' }] },
          ...payload.input,
        ]);
      } else {
        expect(body).toMatchObject({ tools, instructions: 'Base', input: payload.input, reasoning: payload.reasoning });
      }
      return codexEvents([], { [CHATGPT_RESPONSES_LITE_HEADER]: 'true', 'x-upstream-custom': 'retained' });
    }, { payload, headers: [[CHATGPT_RESPONSES_LITE_HEADER, String(!useResponsesLite)]], model: selectedModel });
    expect(generated.outcome.kind).toBe('stream');
    expect(getHeader(generated.http!.headers, CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(getHeader(generated.http!.headers, 'x-upstream-custom')).toBe('retained');
    expect(payload).toEqual(original);
  });

  test('generation 401 retries with identical serialized Lite bytes and metadata, updating only authorization', async () => {
    const harness = createChatGPTHarness();
    const sent: { body: string; headers: Headers }[] = [];
    const answer = await readResponses(harness, async (url, init) => {
      if (url.endsWith('/oauth/token')) {
        return Response.json({ access_token: 'retried', refresh_token: 'rotated', expires_in: 3600 });
      }
      sent.push({ body: decodeBodyText(init.body), headers: new Headers(init.headers) });
      return sent.length === 1
        ? Response.json({ error: { code: 'expired_token', message: 'Expired' } }, { status: 401 })
        : codexEvents([]);
    }, {
      payload: { ...defaultPayload, tools: [{ type: 'custom', name: 'lookup' }] },
      headers: [],
      model: LITE_MODEL,
    });
    expect(answer.outcome.kind).toBe('stream');
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(sent[0]!.headers.get('authorization')).toBe('Bearer access');
    expect(sent[1]!.headers.get('authorization')).toBe('Bearer retried');
    sent.forEach(request => request.headers.delete('authorization'));
    expect([...sent[1]!.headers]).toEqual([...sent[0]!.headers]);
    expect(sent[0]!.headers.get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(harness.state.accounts[0]).toMatchObject({ refresh_token: 'rotated', accessToken: { token: 'retried' } });
  });

  test('restores terminal compaction output and projects moved Lite response fields', async () => {
    const harness = createChatGPTHarness();
    const item: OpenAIResponsesCompactionItemEx = {
      type: 'compaction',
      id: 'cmp_native',
      encrypted_content: 'OPAQUE_NATIVE_BLOB',
      metadata: { turn_id: 'turn_native' },
      internal_chat_message_metadata_passthrough: { turn_id: 'turn_native' },
    };
    const terminal: OpenAIResponsesResultEx = {
      id: 'resp_native',
      object: 'response',
      model: DEFAULT_MODEL.id,
      status: 'completed',
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 15, output_tokens: 25, total_tokens: 40 },
    };
    const restored = await readResponses(harness, async () => codexEvents([
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.compaction.compacting', item_id: item.id, output_index: 0 },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: terminal },
    ]));
    expect(restored.events).toMatchObject([
      { ok: true, value: { type: 'response.output_item.added', item } },
      { ok: true, value: { type: 'response.compaction.compacting', item_id: item.id } },
      { ok: true, value: { type: 'response.output_item.done', item } },
      { ok: true, value: { type: 'response.completed', response: { ...terminal, output: [item] } } },
    ]);

    const tools = [{ type: 'function' as const, name: 'lookup', parameters: { type: 'object' } }];
    const wireCall = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', namespace: 'functions', arguments: '{}', status: 'completed', future: 'retained' };
    const opaque = { type: 'reasoning', id: 'rs_opaque', summary: [], encrypted_content: 'opaque+encrypted==' };
    const future = { type: 'response.future', data: { retained: true }, sequence_number: 1 };
    const wireResponse = {
      id: 'resp_1',
      object: 'response',
      model: LITE_MODEL.id,
      status: 'completed',
      error: null,
      incomplete_details: null,
      output: [wireCall, opaque],
      instructions: null,
      tools: [],
      parallel_tool_calls: false,
      reasoning: { effort: 'medium', summary: 'detailed', context: 'all_turns', mode: 'future_mode' },
      service_tier: 'future_tier',
      tool_choice: 'auto',
      future: 'retained',
    };
    const projected = await readResponses(harness, async () => codexEvents([
      { type: 'response.output_item.added', output_index: 0, item: wireCall },
      future,
      { type: 'response.output_item.done', output_index: 0, item: wireCall },
      { type: 'response.completed', response: wireResponse },
    ], { [CHATGPT_RESPONSES_LITE_HEADER]: 'true' }), { payload: { ...defaultPayload, tools }, headers: [], model: LITE_MODEL });
    expect(getHeader(projected.http!.headers, 'content-type')).toBe('text/event-stream');
    expect(projected.events).toMatchObject([
      { ok: true, value: { type: 'response.output_item.added', item: wireCall } },
      { ok: true, value: future },
      { ok: true, value: { type: 'response.output_item.done', item: wireCall } },
      { ok: true, value: { type: 'response.completed', response: { ...wireResponse, tools, instructions: 'Be brief.' } } },
    ]);
  });

  test('strips unsupported parameters, injects default instructions on Standard, and projects turn metadata', async () => {
    const harness = createChatGPTHarness();
    const sent: { headers: Headers; body: Record<string, unknown> }[] = [];
    const transport: Fetcher = async (_url, init) => {
      sent.push({ headers: new Headers(init.headers), body: decodeBodyJson(init.body) });
      return codexEvents([]);
    };

    const unsupported = {
      max_output_tokens: 1024,
      temperature: 0.7,
      top_p: 0.9,
      frequency_penalty: 0.1,
      presence_penalty: 0.2,
      user: 'caller',
      metadata: { trace_id: 'abc' },
      prompt_cache_retention: '24h',
      safety_identifier: 'caller',
      stream_options: { include_obfuscation: false, include_usage: true },
    };
    const headers: HttpHeaders = [
      ['session-id', 'stable-session'],
      ['x-codex-turn-metadata', '{"window_id":"old-window","request_kind":"turn"}'],
      ['originator', 'caller'],
      ['cf-connecting-ip', '203.0.113.10'],
      ['openai-beta', 'responses=experimental'],
    ];
    await readResponses(harness, transport, {
      payload: {
        model: 'published-model',
        input: [{ type: 'message', role: 'developer', content: 'inline instructions' }],
        ...unsupported,
      },
      headers,
    });
    const toolNamespaces = { namespaces: [{ name: 'shell', tools: ['exec'] }] };
    await readResponses(harness, transport, {
      payload: {
        model: 'published-model',
        input: [],
        prompt_cache_key: 'caller-cache',
        client_metadata: {
          session_id: 'body-session',
          'x-codex-installation-id': 'caller-installation',
          'x-codex-turn-metadata': JSON.stringify({
            window_id: 'new-window',
            request_kind: 'compaction',
            compaction: { trigger: 'auto', reason: 'context_limit' },
            turn_started_at_unix_ms: 1700000000002,
            tool_namespaces_info: toolNamespaces,
          }),
        },
      } as CanonicalOpenAIResponsesPayload,
      headers,
    });

    const [first, second] = sent;
    expect(first!.body.instructions).toBe("You're a helpful assistant.");
    for (const field of Object.keys(unsupported)) expect(first!.body).not.toHaveProperty(field);
    expect(Object.fromEntries(first!.headers)).toMatchObject({
      authorization: 'Bearer access',
      'chatgpt-account-id': 'account',
      originator: CHATGPT_ORIGINATOR,
      'user-agent': CHATGPT_USER_AGENT,
      'session-id': 'stable-session',
      'x-codex-window-id': 'old-window',
    });
    expect(first!.headers.has('cf-connecting-ip')).toBe(false);
    expect(first!.headers.has('openai-beta')).toBe(false);

    const headerMeta = JSON.parse(second!.headers.get('x-codex-turn-metadata')!) as Record<string, unknown>;
    expect(headerMeta).toMatchObject({
      installation_id: 'caller-installation',
      session_id: 'body-session',
      window_id: 'new-window',
      request_kind: 'compaction',
      turn_started_at_unix_ms: 1700000000002,
    });
    expect(headerMeta).not.toHaveProperty('tool_namespaces_info');
    const bodyMeta = second!.body.client_metadata as Record<string, string>;
    expect(JSON.parse(bodyMeta['x-codex-turn-metadata']!)).toMatchObject({ ...headerMeta, tool_namespaces_info: toolNamespaces });
  });

  test('terminal 401 persists session_terminated, renewable 401 retries once, and quota updates replace only observed family', async () => {
    const termHarness = createChatGPTHarness();
    const termFetcher = vi.fn<Fetcher>(async () => Response.json({ error: { code: 'token_invalidated', message: 'session ended' } }, { status: 401 }));
    const terminated = await readResponses(termHarness, termFetcher);
    expect(terminated.http?.status).toBe(503);
    expect(terminated.outcome).toMatchObject({ kind: 'error', source: 'local' });
    expect(termHarness.state.accounts[0]!.state).toBe('session_terminated');
    expect(termFetcher).toHaveBeenCalledOnce();
    await readResponses(termHarness, termFetcher);
    expect(termFetcher).toHaveBeenCalledOnce();

    const retryHarness = createChatGPTHarness();
    const last = { error: { code: 'expired_token', message: 'Still expired' } };
    const retryFetcher = vi.fn<Fetcher>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'expired_token', message: 'Expired' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'retried', refresh_token: 'rotated', expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json(last, { status: 401, headers: { 'x-upstream-marker': 'kept' } }));
    const persistent401 = await readResponses(retryHarness, retryFetcher);
    expect(retryFetcher).toHaveBeenCalledTimes(3);
    expect(persistent401.http?.status).toBe(401);
    expect(getHeader(persistent401.http!.headers, 'x-upstream-marker')).toBe('kept');
    expect(persistent401.outcome).toEqual({ kind: 'error', source: 'upstream', error: last });

    const quotaHarness = createChatGPTHarness();
    const until = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString();
    const unrelated = { fetchedAt: 1, data: { observed_at: '2026-06-05T00:00:00Z', active_limit: 'other', primary_used_percent: 100, ratelimited_until: until } };
    quotaHarness.state.accounts[0]!.quotaSnapshot = { other: unrelated };
    const rated = await readResponses(quotaHarness, async () => Response.json({ error: { message: 'rate limited' } }, {
      status: 429,
      headers: { 'x-codex-active-limit': 'premium', 'x-codex-primary-used-percent': '100', 'x-codex-primary-reset-after-seconds': '3600' },
    }));
    expect(rated.http?.status).toBe(429);
    expect(quotaHarness.state.accounts[0]!.quotaSnapshot!.premium!.data.ratelimited_until).toBeDefined();
    await readResponses(quotaHarness, async () => codexEvents([], { 'x-codex-active-limit': 'premium', 'x-codex-primary-used-percent': '42' }));
    expect(quotaHarness.state.accounts[0]!.quotaSnapshot).toMatchObject({ other: unrelated, premium: { data: { primary_used_percent: 42 } } });
    expect(quotaHarness.state.accounts[0]!.quotaSnapshot!.premium!.data.ratelimited_until).toBeUndefined();
  });

  test('non-JSON errors, pre-header transport failures, cancellation, and arbitrary throws remain distinct', async () => {
    const harness = createChatGPTHarness();
    const nonJson = await readResponses(harness, async () => new Response('upstream bytes\nnot JSON', {
      status: 503,
      statusText: 'Upstream failure',
      headers: { 'content-type': 'application/problem+json', 'x-upstream-custom': 'retained' },
    }));
    expect(nonJson.http).toMatchObject({ status: 503, statusText: 'Upstream failure' });
    expect(getHeader(nonJson.http!.headers, 'x-upstream-custom')).toBe('retained');
    expect(nonJson.outcome).toMatchObject({ kind: 'error', source: 'upstream', error: { error: { message: 'upstream bytes\nnot JSON' } } });

    const rootCause = new Error('socket reset');
    const failure = new HttpTransportError(new Error('network', { cause: rootCause }));
    const network = await readResponses(harness, async () => { throw failure; });
    expect(network.http).toBeNull();
    expect(network.outcome).toMatchObject({
      kind: 'error',
      source: 'upstream',
      error: { error: { type: 'api_error', message: 'network', provider_specific_fields: { name: 'HttpTransportError' } } },
    });

    const cancelledFetcher = vi.fn<Fetcher>();
    const cancelled = await readResponses(harness, cancelledFetcher, { signal: AbortSignal.abort(new Error('left')) });
    expect(cancelled.http).toBeNull();
    expect(cancelled.outcome).toMatchObject({ kind: 'error', source: 'local', error: { error: { message: 'Upstream request cancelled' } } });
    expect(cancelledFetcher).not.toHaveBeenCalled();

    const panic = new Error('unexpected provider failure');
    await expect(readResponses(harness, async () => { throw panic; })).rejects.toBe(panic);
  });

  test('output restoration failure closes the upstream stream and yields a protocol stream error item', async () => {
    const harness = createChatGPTHarness();
    const cancel = vi.fn();
    const item = { type: 'reasoning', id: 'rs_conflict', summary: [], encrypted_content: 'opaque' };
    const chunk = new TextEncoder().encode(
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item })}\n\n`
      + `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item })}\n\n`,
    );
    const result = await readResponses(harness, async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(chunk); },
      cancel,
    })));
    expect(result.outcome.kind).toBe('stream');
    expect(result.events).toHaveLength(2);
    expect(result.events[0]).toMatchObject({ ok: true, value: { type: 'response.output_item.added', output_index: 0, item } });
    expect(result.events[1]).toEqual({
      ok: false,
      error: { kind: 'protocol', cause: expect.any(TypeError) },
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  test.each([undefined, ''] as const)('Responses Lite model with instructions=%j omits default instructions and preserves caller-supplied additional_tools and base-instructions input', async instructions => {
    const harness = createChatGPTHarness();
    const additionalToolsItem = {
      type: 'additional_tools' as const,
      role: 'developer' as const,
      id: 'at_caller',
      tools: [{ type: 'custom' as const, name: 'caller_tool' }],
    };
    const baseInstructionsItem = {
      type: 'message' as const,
      role: 'developer' as const,
      id: 'msg_caller_base',
      content: [{ type: 'input_text' as const, text: 'Caller Lite base instructions' }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['model.base_instructions'] },
    };
    const userItem = { type: 'message' as const, role: 'user' as const, content: 'Hello Lite' };
    const payload: CanonicalOpenAIResponsesPayload = {
      model: 'published-model',
      ...(instructions === undefined ? {} : { instructions }),
      input: [additionalToolsItem, baseInstructionsItem, userItem],
    };

    let sentBody: Record<string, unknown> | undefined;
    const result = await readResponses(harness, async (_url, init) => {
      sentBody = decodeBodyJson(init.body);
      return codexEvents([], { [CHATGPT_RESPONSES_LITE_HEADER]: 'true' });
    }, { payload, headers: [], model: LITE_MODEL });

    expect(result.outcome.kind).toBe('stream');
    expect(sentBody).toBeDefined();
    expect(sentBody).not.toHaveProperty('instructions');
    expect(JSON.stringify(sentBody)).not.toContain("You're a helpful assistant.");
    expect(sentBody!.input).toEqual([additionalToolsItem, baseInstructionsItem, userItem]);
  });
});
