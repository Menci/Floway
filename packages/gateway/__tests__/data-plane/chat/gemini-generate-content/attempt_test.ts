import { test, vi } from 'vitest';

import { geminiGenerateContentAttempt } from '../../../../src/data-plane/chat/gemini-generate-content/attempt.ts';
import { initRepo } from '../../../../src/repo/index.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import { mockChatGatewayCtx } from '../../../test-utils/gateway-ctx.ts';
import { doneFrame, eventFrame, parseJSONWithRawNumbers, type ModelEndpoints } from '@floway-dev/protocols/common';
import { collectGeminiGenerateContentProtocolEventsToResult, type GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { assertEquals, stubUpstream, stubUpstreamModel } from '@floway-dev/test-utils';
import { decodeResponseBody, type AnthropicMessagesUpstreamCallOptions, type ModelCandidate, directFetcher, type UpstreamCallResult, type UpstreamCallOptions, type UpstreamStreamResult } from '@floway-dev/upstream';

const API_KEY_ID = 'key_gemini_attempt_test';

const makeGatewayCtx = () => mockChatGatewayCtx({ apiKeyId: API_KEY_ID, wantsStream: true });

const makePayload = (overrides: Partial<GeminiGenerateContentPayload> = {}): GeminiGenerateContentPayload => ({
  contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
  ...overrides,
});

const installRepo = (): InMemoryRepo => {
  const repo = new InMemoryRepo();
  initRepo(repo);
  return repo;
};

const makeCandidate = (overrides: {
  upstream?: string;
  endpoints?: ModelEndpoints;
  rules?: ModelCandidate['rules'];
  enabledFlags?: ModelCandidate['model']['enabledFlags'];
  callAnthropicMessagesCountTokens?: (model: unknown, body: unknown, signal?: AbortSignal, opts?: AnthropicMessagesUpstreamCallOptions) => Promise<UpstreamCallResult>;
  callGeminiGenerateContentCountTokens?: (model: unknown, body: unknown, signal?: AbortSignal, opts?: UpstreamCallOptions) => Promise<UpstreamCallResult>;
  callOpenAIChatCompletions?: (model: unknown, body: unknown, signal?: AbortSignal, opts?: UpstreamCallOptions) => Promise<UpstreamStreamResult<OpenAIChatCompletionsStreamEvent>>;
} = {}): ModelCandidate => {
  const upstream = overrides.upstream ?? 'up_test';
  const instance = stubUpstream({
    callAnthropicMessagesCountTokens: overrides.callAnthropicMessagesCountTokens,
    callGeminiGenerateContentCountTokens: overrides.callGeminiGenerateContentCountTokens,
    callOpenAIChatCompletions: overrides.callOpenAIChatCompletions,
  });
  return {
    upstream: {
      upstreamId: upstream, kind: 'custom', name: upstream, inboundHeaderAllowlist: [],
      instance,
    },
    model: stubUpstreamModel({
      ...(overrides.endpoints ? { endpoints: overrides.endpoints } : {}),
      ...(overrides.enabledFlags ? { enabledFlags: overrides.enabledFlags } : {}),
    }),
    ...(overrides.rules === undefined ? {} : { rules: overrides.rules }),
    fetcher: directFetcher,
  };
};

test.each(['top-level', 'user-first', 'inline-first'] as const)('native countTokens rewrites Gemini system instructions (%s)', async scenario => {
  installRepo();
  const hasSystemInstruction = scenario === 'top-level';
  const systemInstruction = { parts: [{ text: 'base rules' }] };
  const user = hasSystemInstruction ? { role: 'user', parts: [{ text: 'hello' }] } : { parts: [{ text: 'hello' }] };
  const inline = { role: 'system', parts: [{ text: 'inline rules' }] };
  const developer = { role: 'developer', parts: [{ text: 'more rules' }, { inlineData: { mimeType: 'image/png', data: 'AA==' } }] };
  const toolResult = { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { ok: true } } }] };
  const payload = makePayload({
    ...(hasSystemInstruction ? { systemInstruction } : {}),
    contents: scenario === 'inline-first' ? [inline, user, developer, toolResult] : [user, inline, developer, toolResult],
  });
  const callGeminiGenerateContentCountTokens = vi.fn(async (_model: unknown, _body: unknown) => ({
    http: Response.json({ totalTokens: 1 }),
    modelKey: 'k',
  }));
  await geminiGenerateContentAttempt.countTokens({
    payload,
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({
      endpoints: { geminiGenerateContent: {} },
      enabledFlags: new Set(['rewrite-all-system-to-user']),
      callGeminiGenerateContentCountTokens,
    }),
    headers: new Headers(),
  });
  const rewrittenInline = { ...inline, role: 'user' };
  assertEquals(callGeminiGenerateContentCountTokens.mock.calls[0]?.[1], {
    ...(scenario !== 'user-first' ? { systemInstruction: { parts: [{ text: '' }] } } : {}),
    contents: [
      ...(hasSystemInstruction ? [{ ...systemInstruction, role: 'user' }] : []),
      ...(scenario === 'inline-first' ? [rewrittenInline, user] : [user, rewrittenInline]),
      { ...developer, role: 'user' },
      toolResult,
    ],
  });
});

test('countTokens merges consecutive user, developer, and system Gemini contents without merging model turns', async () => {
  installRepo();
  const callGeminiGenerateContentCountTokens = vi.fn(async (_model: unknown, _body: unknown) => ({
    http: Response.json({ totalTokens: 1 }),
    modelKey: 'k',
  }));
  await geminiGenerateContentAttempt.countTokens({
    payload: makePayload({
      systemInstruction: { parts: [{ text: 'base rules' }] },
      contents: [
        { parts: [{ text: 'hello' }] },
        { role: 'user', parts: [{ text: 'world' }] },
        { role: 'model', parts: [{ text: 'reply 1' }] },
        { role: 'model', parts: [{ text: 'reply 2' }] },
      ],
    }),
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({
      endpoints: { geminiGenerateContent: {} },
      enabledFlags: new Set(['rewrite-all-system-to-user', 'merge-consecutive-same-role-messages']),
      callGeminiGenerateContentCountTokens,
    }),
    headers: new Headers(),
  });
  assertEquals(callGeminiGenerateContentCountTokens.mock.calls[0]?.[1], {
    systemInstruction: { parts: [{ text: '' }] },
    contents: [
      { role: 'user', parts: [{ text: 'base rules' }, { text: 'hello' }, { text: 'world' }] },
      { role: 'model', parts: [{ text: 'reply 1' }] },
      { role: 'model', parts: [{ text: 'reply 2' }] },
    ],
  });
});

test('countTokens translates Gemini generateContent to Anthropic Messages count_tokens and reshapes to totalTokens envelope', async () => {
  installRepo();
  let upstreamBody: Record<string, unknown> | undefined;
  let callOptions: AnthropicMessagesUpstreamCallOptions | undefined;
  const callAnthropicMessagesCountTokens = vi.fn(async (_model, body, _signal, opts): Promise<UpstreamCallResult> => {
    upstreamBody = body as Record<string, unknown>;
    callOptions = opts;
    return {
      http: new Response(JSON.stringify({ input_tokens: 42 }), {
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
      }),
      modelKey: 'k',
    };
  });
  const result = await geminiGenerateContentAttempt.countTokens({
    payload: makePayload({ systemInstruction: { parts: [{ text: 'system' }] } }),
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({ callAnthropicMessagesCountTokens }),
    headers: new Headers({ 'anthropic-beta': 'must-not-cross-source-protocols' }),
  });

  assertEquals(result.type, 'plain');
  if (result.type !== 'plain') throw new Error('unreachable');
  assertEquals(result.http.status, 200);
  const body = JSON.parse(decodeResponseBody(result.body));
  assertEquals(body, { totalTokens: 42 });
  assertEquals(callOptions?.anthropicBeta, []);
  assertEquals(callOptions?.headers.has('anthropic-beta'), false);
  // The Anthropic Messages count_tokens body should never carry the translation-time
  // `stream: true` flag — that field belongs to the streaming path only.
  if (upstreamBody === undefined) throw new Error('upstreamBody not captured');
  assertEquals('stream' in upstreamBody, false);
});

test('countTokens accepts the upstream total_tokens dialect', async () => {
  installRepo();
  const totalTokensResp = await geminiGenerateContentAttempt.countTokens({
    payload: makePayload(),
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({
      callAnthropicMessagesCountTokens: async () => ({
        http: new Response(JSON.stringify({ total_tokens: 19 }), { status: 200, headers: new Headers({ 'content-type': 'application/json' }) }),
        modelKey: 'k',
      }),
    }),
    headers: new Headers(),
  });
  assertEquals(totalTokensResp.type, 'plain');
  if (totalTokensResp.type !== 'plain') throw new Error('unreachable');
  assertEquals(JSON.parse(decodeResponseBody(totalTokensResp.body)), { totalTokens: 19 });
});

test('countTokens runs the same shape cleanup chain generate does, and skips it natively', async () => {
  installRepo();
  let translatedBody: Record<string, unknown> | undefined;
  let nativeBody: Record<string, unknown> | undefined;

  const payload = makePayload({
    tools: [{ googleSearch: {} }, { functionDeclarations: [{ name: 'lookup' }] }],
    safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }],
    contents: [{ role: 'user', parts: [{ text: 'hi' }, { fileData: { fileUri: 'gs://bucket/f.pdf' } }] }],
  });

  await geminiGenerateContentAttempt.countTokens({
    payload,
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({
      callAnthropicMessagesCountTokens: async (_model, body) => {
        translatedBody = body as Record<string, unknown>;
        return { http: Response.json({ input_tokens: 1 }), modelKey: 'k' };
      },
    }),
    headers: new Headers(),
  });

  await geminiGenerateContentAttempt.countTokens({
    payload,
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({
      endpoints: { geminiGenerateContent: {} },
      callGeminiGenerateContentCountTokens: async (_model, body) => {
        nativeBody = body as Record<string, unknown>;
        return { http: Response.json({ totalTokens: 1 }), modelKey: 'k' };
      },
    }),
    headers: new Headers(),
  });

  // A translated target cannot express these fields, so the shared cleanup
  // removes them; a native upstream receives the payload as shaped.
  assertEquals(translatedBody?.safetySettings, undefined);
  assertEquals(nativeBody?.safetySettings, payload.safetySettings);
  assertEquals(nativeBody?.contents, payload.contents);
  assertEquals(nativeBody?.tools, payload.tools);
});

test('native countTokens clones rawJSON values and applies alias rules', async () => {
  installRepo();
  let capturedBody: Record<string, unknown> | undefined;
  const parsedArgs = parseJSONWithRawNumbers('{"huge":1e400}') as Record<string, unknown>;
  const payload = makePayload({
    contents: [{
      role: 'model',
      parts: [{ functionCall: { name: 'calc', args: parsedArgs } }],
    }],
  });

  const result = await geminiGenerateContentAttempt.countTokens({
    payload,
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({
      endpoints: { geminiGenerateContent: {} },
      rules: { reasoning: { budget_tokens: 2048 } },
      callGeminiGenerateContentCountTokens: async (_model, body) => {
        capturedBody = body as Record<string, unknown>;
        return { http: Response.json({ totalTokens: 12 }), modelKey: 'k' };
      },
    }),
    headers: new Headers(),
  });

  assertEquals(result.type, 'plain');
  if (result.type !== 'plain') throw new Error('unreachable');
  assertEquals(JSON.parse(decodeResponseBody(result.body)), { totalTokens: 12 });
  assertEquals(capturedBody?.generationConfig, { thinkingConfig: { thinkingBudget: 2048 } });
  const forwardedArgs = (capturedBody?.contents as Array<{ parts?: Array<{ functionCall?: { args?: Record<string, unknown> } }> }>)[0]?.parts?.[0]?.functionCall?.args;
  assertEquals(JSON.stringify(forwardedArgs), '{"huge":1e400}');
});

test('translated countTokens uses trip.error for structured Anthropic upstream errors and falls back on non-JSON bodies', async () => {
  installRepo();
  const structuredResp = await geminiGenerateContentAttempt.countTokens({
    payload: makePayload(),
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({
      callAnthropicMessagesCountTokens: async () => ({
        http: Response.json(
          { type: 'error', error: { type: 'invalid_request_error', message: 'messages is invalid' } },
          { status: 400, headers: { 'request-id': 'req-anthropic-err' } },
        ),
        modelKey: 'k',
      }),
    }),
    headers: new Headers(),
  });

  assertEquals(structuredResp.type, 'plain');
  if (structuredResp.type !== 'plain') throw new Error('unreachable');
  assertEquals(structuredResp.http.status, 400);
  assertEquals(structuredResp.http.headers.get('request-id'), 'req-anthropic-err');
  assertEquals(JSON.parse(decodeResponseBody(structuredResp.body)), {
    error: {
      code: 400,
      message: 'messages is invalid',
      status: 'INVALID_ARGUMENT',
      details: [{ '@type': 'type.googleapis.com/google.protobuf.Struct', value: { type: 'invalid_request_error' } }],
    },
  });

  const plainTextResp = await geminiGenerateContentAttempt.countTokens({
    payload: makePayload(),
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({
      callAnthropicMessagesCountTokens: async () => ({
        http: new Response('upstream unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
        modelKey: 'k',
      }),
    }),
    headers: new Headers(),
  });
  assertEquals(plainTextResp.type, 'plain');
  if (plainTextResp.type !== 'plain') throw new Error('unreachable');
  assertEquals(plainTextResp.http.status, 503);
  assertEquals(JSON.parse(decodeResponseBody(plainTextResp.body)), {
    error: { code: 503, message: 'upstream unavailable', status: 'UNAVAILABLE' },
  });
});

test('generate translates flat Chat Completions reasoning_tokens into thoughtsTokenCount and splits candidatesTokenCount', async () => {
  installRepo();
  const result = await geminiGenerateContentAttempt.generate({
    payload: makePayload(),
    ctx: makeGatewayCtx(),
    candidate: makeCandidate({
      endpoints: { openaiChatCompletions: {} },
      callOpenAIChatCompletions: async () => ({
        ok: true,
        modelKey: 'gemini-4-neon',
        http: { status: 200, headers: new Headers() },
        events: (async function* () {
          yield eventFrame<OpenAIChatCompletionsStreamEvent>({
            id: 'chatcmpl_gem', object: 'chat.completion.chunk', created: 0, model: 'gemini-4-neon',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'hi' }, finish_reason: null }],
          });
          yield eventFrame<OpenAIChatCompletionsStreamEvent>({
            id: 'chatcmpl_gem', object: 'chat.completion.chunk', created: 0, model: 'gemini-4-neon',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: 96,
              completion_tokens: 45,
              total_tokens: 141,
              prompt_tokens_details: { cached_tokens: 0 },
              reasoning_tokens: 26,
            } as unknown as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>,
          });
          yield doneFrame();
        })(),
      }),
    }),
    headers: new Headers(),
  });
  assertEquals(result.type, 'events');
  if (result.type !== 'events') throw new Error('unreachable');
  const assembled = await collectGeminiGenerateContentProtocolEventsToResult(result.events);
  assertEquals(assembled.usageMetadata, {
    promptTokenCount: 96,
    candidatesTokenCount: 19,
    thoughtsTokenCount: 26,
    totalTokenCount: 141,
    cachedContentTokenCount: 0,
  });
  assertEquals((await result.finalMetadata)?.billableUsage, {
    input: 96, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 45,
  });
});
