import { describe, expect, it } from 'vitest';

import {
  buildTestResponsesEntries,
  createStubPeerBodies,
  createStubResponsesPlugin,
  invokeHttpEntry,
  makeSimpleResponseEvents,
  parseSseEvents,
  seedUpstreamModel,
} from './fixtures.ts';
import {
  createEncodeOpenAIResponsesHttpStage,
  openaiResponsesPanicResponse,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/encode-http.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/items.ts';
import { normalizeOpenAIResponsesUsageObject } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/usage.ts';
import { parseOpenAIResponsesHttpStage } from '../../../../../src/data-plane/pipelines/chat/openai-responses/parse-http.ts';
import { openaiResponsesHttpSpace } from '../../../../../src/data-plane/pipelines/chat/openai-responses/space.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import { compile, createStream, ok, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { encodeJsonBody, streamOutcome } from '@floway-dev/upstream';

describe('OpenAI Responses pipeline composition and HTTP transport', () => {
  it('composes HTTP, compact, and WebSocket entries and serves streaming HTTP with metering and reasoning header', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo);

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    const plugin = createStubResponsesPlugin({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(payload);
        return {
          outcome: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: 'Streamed hello',
              usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27 },
            }).map(e => ok(e)),
          },
        };
      },
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const { response, bodyText } = await invokeHttpEntry(entries.httpEntry, env, {
      body: {
        model: 'gpt-test',
        stream: true,
        include: ['reasoning.encrypted_content'],
        input: 'Say hi',
      },
    });

    expect(response.status, bodyText).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get(OPENAI_RESPONSES_REASONING_INCLUDED_HEADER)).toBe(OPENAI_RESPONSES_REASONING_INCLUDED_VALUE);

    const frames = parseSseEvents(bodyText);
    expect(frames.some(f => f.event === 'response.created')).toBe(true);
    expect(frames.some(f => f.event === 'response.output_text.delta' && f.data.includes('Streamed hello'))).toBe(true);
    expect(frames.some(f => f.event === 'response.completed')).toBe(true);
    expect(frames.at(-1)?.data).toBe('[DONE]');

    expect(seenPayloads).toHaveLength(1);
    expect(seenPayloads[0]!.model).toBe('gpt-test');

    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'input_tokens', quantity: '20' }));
    expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'output_tokens', quantity: '7' }));

    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]!.ttftSamplesOk).toBe(1);
    expect(perfRows[0]!.tpotSamples).toBe(1);
  });

  it('collects non-streaming HTTP requests to JSON and drains the stream so metering settles cleanly', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo);
    const entries = buildTestResponsesEntries();

    const { response, bodyText } = await invokeHttpEntry(entries.httpEntry, env, {
      body: {
        model: 'gpt-test',
        stream: false,
        input: 'Hello',
      },
    });

    expect(response.status, bodyText).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const json = JSON.parse(bodyText) as {
      object: string;
      status: string;
      output: { type: string; content?: { text: string }[] }[];
    };
    expect(json.object).toBe('response');
    expect(json.status).toBe('completed');
    const messageItem = json.output.find(item => item.type === 'message');
    expect(messageItem?.content?.[0]?.text).toBe('Hello from Responses!');

    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'input_tokens', quantity: '12' }));
  });

  it('returns 400 on invalid JSON/schema, 404 on missing model, and 502 from openaiResponsesPanicResponse', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    const entries = buildTestResponsesEntries();

    const badJson = await invokeHttpEntry(entries.httpEntry, env, {
      body: null,
      rawBody: '{not valid json',
    });
    expect(badJson.response.status).toBe(400);
    expect(JSON.parse(badJson.bodyText)).toMatchObject({ error: { type: 'invalid_request_error' } });

    const missingModel = await invokeHttpEntry(entries.httpEntry, env, {
      body: { model: 'nonexistent-model', input: 'hi' },
    });
    expect(missingModel.response.status).toBe(404);

    const panicResp = openaiResponsesPanicResponse(new Error('boom'));
    expect(panicResp.status).toBe(502);
    const panicBody = await panicResp.json() as { error: { type: string; message: string; provider_specific_fields?: unknown } };
    expect(panicBody.error.type).toBe('internal_error');
    expect(panicBody.error.message).toContain('boom');
    expect(panicBody.error.provider_specific_fields).toBeDefined();
  });

  it('catches mid-stream producer panics inside encode-http and emits error, response.failed, and [DONE]', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo);

    const plugin = createStubResponsesPlugin({
      onGenerate: async () => ({
        outcome: {
          kind: 'generator',
          async *create() {
            const events = makeSimpleResponseEvents({ text: 'partial' });
            yield ok(events[0]!);
            yield ok(events[1]!);
            throw new Error('simulated mid-stream producer crash');
          },
        },
      }),
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const { response, bodyText } = await invokeHttpEntry(entries.httpEntry, env, {
      body: { model: 'gpt-test', stream: true, input: 'hi' },
    });

    expect(response.status, bodyText).toBe(200);
    const frames = parseSseEvents(bodyText);
    const errorFrame = frames.find(f => f.event === 'error');
    expect(errorFrame).toBeDefined();
    expect(errorFrame!.data).toContain('simulated mid-stream producer crash');
    const failedFrame = frames.find(f => f.event === 'response.failed');
    expect(failedFrame).toBeDefined();
    expect(JSON.parse(failedFrame!.data)).toMatchObject({
      type: 'response.failed',
      response: { status: 'failed' },
    });
    expect(frames.at(-1)?.data).toBe('[DONE]');
  });

  it('emits SSE keepalive comments when upstream stream pauses past the keepalive interval', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    const miniEntry = compile(openaiResponsesHttpSpace.compose('test:slow-stream', {
      request: { 'http.url': required, 'http.method': required, 'http.headers': required, 'http.body': required },
      response: { 'http.status': required, 'http.headers': required, 'http.body': required },
      stages: [
        parseOpenAIResponsesHttpStage,
        createEncodeOpenAIResponsesHttpStage({ keepAliveIntervalMs: 15 }),
        openaiResponsesHttpSpace.stage.terminal({
          name: 'test:slow-stream',
          request: { payload: required },
          response: { http: required, outcome: required },
          execute: async (_req, scope) => {
            const stream = createStream(scope, () => (async function* () {
              await new Promise(resolve => setTimeout(resolve, 45));
              for (const event of makeSimpleResponseEvents({ text: 'after pause' })) {
                yield ok(event);
              }
            })());
            return {
              http: { status: 200, statusText: 'OK', headers: [] },
              outcome: streamOutcome(stream),
            };
          },
        }),
      ],
    }));

    const { response, bodyText } = await invokeHttpEntry(miniEntry, env, {
      body: { model: 'gpt-test', stream: true, input: 'wait' },
    });
    expect(response.status, bodyText).toBe(200);
    expect(bodyText).toContain(': keepalive\n\n');
    expect(bodyText).toContain('after pause');
  });

  it('preserves upstream JSON errors and wraps non-JSON upstream errors in Responses error shape', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo);

    const plugin = createStubResponsesPlugin({
      onGenerate: async () => ({
        http: { status: 429, statusText: 'Too Many Requests', headers: [['content-type', 'text/plain'], ['retry-after', '3']] },
        outcome: {
          kind: 'error',
          error: {
            source: 'upstream',
            status: 429,
            headers: [['content-type', 'text/plain'], ['retry-after', '3']],
            body: new TextEncoder().encode('rate limited upstream'),
          },
        },
      }),
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const { response, bodyText } = await invokeHttpEntry(entries.httpEntry, env, {
      body: { model: 'gpt-test', stream: false, input: 'hi' },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('3');
    expect(JSON.parse(bodyText)).toEqual({
      error: {
        type: 'invalid_request_error',
        code: 'invalid_request_error',
        message: 'rate limited upstream',
        param: null,
      },
    });
  });

  it('applies Responses shaping stages (shims, role compatibility, store, cache key, empty tools, DeepSeek/Qwen) and fails loud on invalid exclusive cache subtraction', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-shaped',
        enabledFlags: [
          'openai-responses-agent-message-shim',
          'openai-responses-standalone-tool-output-shim',
          'openai-responses-store-false',
          'strip-prompt-cache-key',
          'empty-tools-tool-choice-none',
          'openai-responses-null-unresolved-function-call-namespace',
          'rewrite-developer-to-system',
          'disable-reasoning-on-forced-tool-choice',
          'vendor-deepseek',
        ],
      },
    });

    const captured: CanonicalOpenAIResponsesPayload[] = [];
    const plugin = createStubResponsesPlugin({
      onGenerate: async ({ payload }) => {
        captured.push(payload);
        return {
          outcome: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-shaped',
              usage: {
                input_tokens: 100,
                output_tokens: 20,
                total_tokens: 120,
                input_tokens_details: {
                  cached_tokens: 30,
                  cache_creation_input_tokens: 10,
                } as unknown as NonNullable<CanonicalOpenAIResponsesPayload['metadata']> & { cached_tokens: number },
              },
            }).map(e => ok(e)),
          },
        };
      },
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const { response, bodyText } = await invokeHttpEntry(entries.httpEntry, env, {
      body: {
        model: 'gpt-shaped',
        stream: false,
        store: true,
        prompt_cache_key: 'cache-1',
        tools: [],
        tool_choice: 'required',
        reasoning: { effort: 'high' },
        temperature: 0.7,
        top_p: 0.9,
        input: [
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'sys rule' }] },
          {
            type: 'agent_message',
            author: 'worker-1',
            recipient: 'coordinator',
            content: [{ type: 'input_text', text: 'from agent' }],
          },
          { type: 'function_call_output', name: 'fetch_status', output: 'standalone output' },
          {
            type: 'additional_tools',
            tools: [{
              type: 'namespace',
              name: 'ns_loaded',
              description: 'loaded ns',
              tools: [{ type: 'function', name: 'lookup', description: 'lookup' }],
            }],
          },
          { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}' },
        ],
      },
    });

    expect(response.status, bodyText).toBe(200);
    expect(captured).toHaveLength(1);
    const wire = captured[0]!;
    expect(wire.store).toBe(false);
    expect(wire.prompt_cache_key).toBeUndefined();
    expect(wire.reasoning).toBeUndefined();
    expect(wire.input[0]).toMatchObject({ type: 'message', role: 'system' });
    expect(wire.input[1]).toMatchObject({ type: 'message', role: 'user' });
    expect(wire.input[2]).toMatchObject({ type: 'message', role: 'user' });
    expect(wire.input[4]).toMatchObject({ type: 'function_call', name: 'lookup', namespace: null });

    const emptyToolsResp = await invokeHttpEntry(entries.httpEntry, env, {
      body: {
        model: 'gpt-shaped',
        stream: false,
        tools: [],
        tool_choice: 'required',
        input: 'no tools here',
      },
    });
    expect(emptyToolsResp.response.status, emptyToolsResp.bodyText).toBe(200);
    expect(captured[1]!.tool_choice).toBe('none');

    const bodyJson = JSON.parse(bodyText) as { usage: { input_tokens_details: Record<string, unknown> } };
    expect(bodyJson.usage.input_tokens_details.cache_write_tokens).toBe(10);
    expect(bodyJson.usage.input_tokens_details.cache_creation_input_tokens).toBeUndefined();

    // Fail-loud contract: exclusive cache subtraction producing negative input_tokens throws RangeError.
    expect(() => normalizeOpenAIResponsesUsageObject(
      {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        input_tokens_details: { cached_tokens: 50 },
      },
      true,
      'up_test/gpt-shaped',
    )).toThrow(RangeError);
  });

  it('translates Responses requests through peerBodies.openaiChatCompletions when target lacks native Responses', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'chat-only-model',
        endpoints: { openaiChatCompletions: {} },
      },
    });

    const entries = buildTestResponsesEntries({
      peerBodies: createStubPeerBodies(),
    });

    const { response, bodyText } = await invokeHttpEntry(entries.httpEntry, env, {
      body: { model: 'chat-only-model', stream: false, input: 'Translate me' },
    });

    expect(response.status, bodyText).toBe(200);
    const parsed = JSON.parse(bodyText) as { status: string; output: { type: string; content?: { text: string }[] }[] };
    expect(parsed.status).toBe('completed');
    const msg = parsed.output.find(item => item.type === 'message');
    expect(msg?.content?.[0]?.text).toBe('Translated reply');
  });

  it('preserves verbatim JSON error body on upstream 400 error', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo);
    const upstreamErrBody = { error: { message: 'bad param', type: 'invalid_request_error', param: 'tools', code: 'bad_tools' } };
    const plugin = createStubResponsesPlugin({
      onGenerate: async () => ({
        http: { status: 400, statusText: 'Bad Request', headers: [['content-type', 'application/json']] },
        outcome: {
          kind: 'error',
          error: {
            source: 'upstream',
            status: 400,
            headers: [['content-type', 'application/json']],
            body: encodeJsonBody(upstreamErrBody),
          },
        },
      }),
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });
    const { response, bodyText } = await invokeHttpEntry(entries.httpEntry, env, {
      body: { model: 'gpt-test', stream: false, input: 'hi' },
    });
    expect(response.status).toBe(400);
    expect(JSON.parse(bodyText)).toEqual(upstreamErrBody);
  });
});
