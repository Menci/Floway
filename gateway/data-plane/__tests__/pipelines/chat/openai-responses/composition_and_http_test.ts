import { afterEach, describe, expect, it } from 'vitest';

import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../../../../src/pipelines/chat/openai-responses/lib/items.ts';
import { applyOpenAIResponsesRoleCompatibility } from '../../../../src/pipelines/chat/openai-responses/lib/shape.ts';
import { rewriteOpenAIResponsesInboundUsageEvent } from '../../../../src/pipelines/chat/openai-responses/lib/usage.ts';
import { renderOpenAIHostError } from '../../../../src/pipelines/common/lib/openai-errors.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import {
  invokeHttpEntry,
  makeSimpleResponseEvents,
  parseSseEvents,
  seedUpstreamModel,
  withStubResponses,
} from './fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { initBackgroundSchedulerResolver } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import { HttpTransportError } from '@floway-dev/http';
import { createLazyText, isLazyText, type TextValue } from '@floway-dev/json-shared';
import { ok } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

afterEach(() => {
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('OpenAI Responses pipeline composition and HTTP transport', () => {
  it('composes HTTP, compact, and WebSocket entries and serves streaming HTTP with metering and reasoning header', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);

    const seenPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const seenModels: string[] = [];
    const { response, bodyText } = await withStubResponses({
      onGenerate: async ({ model, payload }) => {
        seenModels.push(model.id);
        seenPayloads.push(payload);
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: 'Streamed hello',
              usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27 },
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-test',
        stream: true,
        include: ['reasoning.encrypted_content'],
        input: 'Say hi',
      },
    }));

    expect(response.status, bodyText).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get(OPENAI_RESPONSES_REASONING_INCLUDED_HEADER)).toBe(OPENAI_RESPONSES_REASONING_INCLUDED_VALUE);

    const frames = parseSseEvents(bodyText);
    expect(frames.some(f => f.event === 'response.created')).toBe(true);
    expect(frames.some(f => f.event === 'response.output_text.delta' && f.data.includes('Streamed hello'))).toBe(true);
    expect(frames.some(f => f.event === 'response.completed')).toBe(true);
    expect(frames.at(-1)?.data).toBe('[DONE]');

    expect(seenModels).toEqual(['gpt-test']);
    expect(seenPayloads).toHaveLength(1);
    expect('model' in seenPayloads[0]!).toBe(false);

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
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);

    const { response, bodyText } = await withStubResponses({}, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-test',
        stream: false,
        input: 'Hello',
      },
    }));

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

  it('returns 400 on invalid JSON/schema, 404 on missing model, and 500/502 from renderOpenAIHostError', async () => {
    const env = createTestPipelineEnv();

    await withStubResponses({}, async () => {
      const badJson = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: null,
        rawBody: '{not valid json',
      });
      expect(badJson.response.status).toBe(400);
      expect(JSON.parse(badJson.bodyText)).toMatchObject({ error: { type: 'invalid_request_error' } });

      const missingModel = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: { model: 'nonexistent-model', input: 'hi' },
      });
      expect(missingModel.response.status).toBe(404);
    });

    const panicResp = renderOpenAIHostError({ kind: 'panic', error: new Error('boom') })['inbound.http.response'];
    expect(panicResp.head.status).toBe(500);
    expect(panicResp.body).toBeInstanceOf(Uint8Array);
    const panicBody = JSON.parse(new TextDecoder().decode(panicResp.body!)) as {
      error: { type: string; message: string; provider_specific_fields?: unknown };
    };
    expect(panicBody.error.type).toBe('internal_error');
    expect(panicBody.error.message).toContain('boom');
    expect(panicBody.error.provider_specific_fields).toBeDefined();

    const transportPanicResp = renderOpenAIHostError({ kind: 'panic', error: new HttpTransportError(new Error('dial reset')) })['inbound.http.response'];
    expect(transportPanicResp.head.status).toBe(502);
  });

  it('catches mid-stream producer panics inside encode-protocol-response and emits error, response.failed, and [DONE]', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);

    const { response, bodyText } = await withStubResponses({
      onGenerate: async () => ({
        response: {
          kind: 'generator',
          async *create() {
            const events = makeSimpleResponseEvents({ text: 'partial' });
            yield ok(events[0]!);
            yield ok(events[1]!);
            throw new Error('simulated mid-stream producer crash');
          },
        },
      }),
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: { model: 'gpt-test', stream: true, input: 'hi' },
    }));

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

  it('preserves upstream JSON errors and wraps non-JSON upstream errors in Responses error shape', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);

    const { response, bodyText } = await withStubResponses({
      onGenerate: async () => ({
        response: {
          kind: 'error',
          error: {
            kind: 'raw',
            head: { status: 429, headers: [['content-type', 'text/plain'], ['retry-after', '3']] },
            body: { kind: 'text', text: 'rate limited upstream' },
          },
        },
      }),
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: { model: 'gpt-test', stream: false, input: 'hi' },
    }));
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
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-shaped',
        options: stubUpstreamOptions({
          openaiResponsesAgentMessages: 'shim',
          openaiResponsesStandaloneToolOutput: 'shim',
          openaiResponsesStore: 'force-false',
          stripPromptCacheKey: true,
          emptyToolsToolChoiceNone: true,
          openaiResponsesNullUnresolvedFunctionCallNamespace: true,
          instructionRole: 'system',
          openaiResponsesDisableThinkingStyle: 'effort-none',
        }),
      },
    });

    const captured: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const { response, bodyText, emptyToolsResp } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        captured.push(payload);
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-shaped',
              usage: {
                input_tokens: 100,
                output_tokens: 20,
                total_tokens: 120,
                input_tokens_details: Object.assign(
                  { cached_tokens: 30 },
                  { cache_creation_input_tokens: 10 },
                ),
              },
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const first = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-shaped',
          stream: false,
          store: true,
          prompt_cache_key: 'cache-1',
          tools: [],
          tool_choice: 'required',
          reasoning: { effort: 'none', summary: 'auto' },
          temperature: 0.7,
          top_p: 0.9,
          input: [
            { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'sys rule' }] },
            {
              type: 'agent_message',
              author: 'worker-1',
              recipient: 'coordinator',
              content: [{ type: 'input_text', text: 'from agent <1 & 2>' }],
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
      const second = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-shaped',
          stream: false,
          tools: [],
          tool_choice: 'required',
          input: 'no tools here',
        },
      });
      return { response: first.response, bodyText: first.bodyText, emptyToolsResp: second };
    });

    expect(response.status, bodyText).toBe(200);
    expect(captured).toHaveLength(2);
    const wire = captured[0]!;
    expect(wire.store).toBe(false);
    expect(wire.prompt_cache_key).toBeUndefined();
    expect(wire.reasoning).toEqual({ effort: 'none', summary: 'auto' });
    expect(wire).not.toHaveProperty('thinking');
    expect(wire.input[0]).toMatchObject({ type: 'message', role: 'system' });
    expect(wire.input[1]).toMatchObject({
      type: 'message',
      role: 'user',
      content: [{
        type: 'input_text',
        text: expect.stringContaining('\nfrom agent <1 & 2>\n</agent-message>'),
      }],
    });
    expect(wire.input[2]).toMatchObject({ type: 'message', role: 'user' });
    expect(wire.input[4]).toMatchObject({ type: 'function_call', name: 'lookup', namespace: null });

    expect(emptyToolsResp.response.status, emptyToolsResp.bodyText).toBe(200);
    expect(captured[1]!.tool_choice).toBe('none');

    const bodyJson = JSON.parse(bodyText) as { usage: { input_tokens_details: Record<string, unknown> } };
    expect(bodyJson.usage.input_tokens_details.cache_write_tokens).toBe(10);
    expect(bodyJson.usage.input_tokens_details.cache_creation_input_tokens).toBeUndefined();

    // Fail-loud contract: exclusive cache subtraction contradicting total_tokens throws RangeError.
    expect(() => rewriteOpenAIResponsesInboundUsageEvent(
      {
        type: 'response.completed',
        sequence_number: 0,
        response: {
          id: 'resp_err',
          object: 'response',
          model: 'gpt-shaped',
          status: 'completed',
          output: [],
          error: null,
          incomplete_details: null,
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            total_tokens: 15,
            input_tokens_details: { cached_tokens: 50 },
          },
        },
      },
      {
        declaredExclusive: true,
        identity: 'up_test/gpt-shaped',
      },
    )).toThrow(RangeError);
  });

  it('translates Responses requests through targets.openaiChatCompletions when target lacks native Responses', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'chat-only-model',
        endpoints: { openaiChatCompletions: {} },
      },
    });

    const { response, bodyText } = await withStubResponses({}, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: { model: 'chat-only-model', stream: false, input: 'Translate me' },
    }));

    expect(response.status, bodyText).toBe(200);
    const parsed = JSON.parse(bodyText) as { status: string; output: { type: string; content?: { text: string }[] }[] };
    expect(parsed.status).toBe('completed');
    const msg = parsed.output.find(item => item.type === 'message');
    expect(msg?.content?.[0]?.text).toBe('Translated reply');
  });

  it('preserves verbatim JSON error body on upstream 400 error', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo);
    const upstreamErrBody = { error: { message: 'bad param', type: 'invalid_request_error', param: 'tools', code: 'bad_tools' } };
    const { response, bodyText } = await withStubResponses({
      onGenerate: async () => ({
        response: {
          kind: 'error',
          error: {
            kind: 'protocol',
            head: { status: 400, headers: [['content-type', 'application/json']] },
            error: upstreamErrBody,
          },
        },
      }),
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: { model: 'gpt-test', stream: false, input: 'hi' },
    }));
    expect(response.status).toBe(400);
    expect(JSON.parse(bodyText)).toEqual(upstreamErrBody);
  });

  it('serializes interleaved output items on OpenAI Responses streams when clientSettings.streamItemSerialization is always', async () => {
    const env = createTestPipelineEnv({
      auth: {
        clientSettings: resolveClientSettings({
          global: { streamItemSerialization: 'always' },
        }),
      },
    });
    await seedUpstreamModel(env.repo);

    const [createdEvent, ...restTemplateEvents] = makeSimpleResponseEvents({ responseId: 'resp_serial', model: 'gpt-test' });
    const completedEvent = restTemplateEvents.at(-1)!;
    const { response, bodyText } = await withStubResponses({
      onGenerate: async () => ({
        response: {
          kind: 'events',
          events: [
            ok(createdEvent!),
            ok({
              type: 'response.output_item.added',
              sequence_number: 1,
              output_index: 0,
              item: { id: 'msg_0', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
            }),
            ok({
              type: 'response.output_item.added',
              sequence_number: 2,
              output_index: 1,
              item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
            }),
            ok({
              type: 'response.output_text.delta',
              sequence_number: 3,
              item_id: 'msg_1',
              output_index: 1,
              content_index: 0,
              delta: 'second',
            }),
            ok({
              type: 'response.output_text.delta',
              sequence_number: 4,
              item_id: 'msg_0',
              output_index: 0,
              content_index: 0,
              delta: 'first',
            }),
            ok({
              type: 'response.output_item.done',
              sequence_number: 5,
              output_index: 0,
              item: { id: 'msg_0', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'first', annotations: [] }] },
            }),
            ok({
              type: 'response.output_item.done',
              sequence_number: 6,
              output_index: 1,
              item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'second', annotations: [] }] },
            }),
            ok(completedEvent),
          ],
        },
      }),
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: { model: 'gpt-test', stream: true, input: 'hi' },
    }));

    expect(response.status, bodyText).toBe(200);
    const events = parseSseEvents(bodyText)
      .filter(e => e.data !== '[DONE]')
      .map(e => JSON.parse(e.data) as { type: string; output_index?: number; delta?: string; sequence_number: number });
    const firstDone = events.findIndex(e => e.type === 'response.output_item.done' && e.output_index === 0);
    const secondAdded = events.findIndex(e => e.type === 'response.output_item.added' && e.output_index === 1);
    expect(firstDone).toBeGreaterThan(-1);
    expect(secondAdded).toBeGreaterThan(firstDone);
    expect(events.map(e => e.sequence_number)).toEqual(events.map((_, index) => index));
  });

  it('rewrites Responses instructions and inline system/developer roles to user when instructionRole is user', async () => {
    const rewriteAllOptions = stubUpstreamOptions({ instructionRole: 'user' });
    const reasoning = { type: 'reasoning' as const, id: 'rs_1', summary: [] };
    const toolResult = { type: 'function_call_output' as const, call_id: 'call_1', output: 'result' };
    const developerContent = [
      { type: 'input_text' as const, text: 'more rules' },
      { type: 'input_image' as const, detail: 'auto' as const, image_url: 'https://example.com/rules.png' },
    ];
    expect(applyOpenAIResponsesRoleCompatibility({
      instructions: 'base rules',
      input: [
        { type: 'message', role: 'user', content: 'hello' },
        reasoning,
        { type: 'message', role: 'system', content: 'inline rules' },
        { type: 'message', role: 'developer', content: developerContent },
        toolResult,
      ],
    }, rewriteAllOptions)).toEqual({
      instructions: '',
      input: [
        { type: 'message', role: 'user', content: 'base rules' },
        { type: 'message', role: 'user', content: 'hello' },
        reasoning,
        { type: 'message', role: 'user', content: 'inline rules' },
        { type: 'message', role: 'user', content: developerContent },
        toolResult,
      ],
    });

    // Only adds empty instructions when the first input item is not a user message.
    const user = { type: 'message' as const, role: 'user' as const, content: 'hello' };
    const system = { type: 'message' as const, role: 'system' as const, content: 'rules' };
    for (const [first, instructions] of [[user, undefined], [reasoning, '']] as const) {
      const rewritten = applyOpenAIResponsesRoleCompatibility({ input: [first, system] }, rewriteAllOptions);
      expect(rewritten.instructions).toBe(instructions);
      expect(rewritten.input).toEqual([first, { ...system, role: 'user' }]);
    }

    // Preserves LazyText instructions without unspilling.
    const lazyInstructions = createLazyText([{
      kind: 'blob',
      blob: {
        fileKey: 'resp-inst-1',
        encoding: 'utf8',
        rawByteLength: 10,
        textByteLength: 10,
        jsonEscapedByteLength: 10,
      },
    }]);
    const lazyRewritten = applyOpenAIResponsesRoleCompatibility<TextValue>({
      instructions: lazyInstructions,
      input: [user],
    }, rewriteAllOptions);
    expect(lazyRewritten.instructions).toBe('');
    expect(lazyRewritten.input[0]?.type).toBe('message');
    if (lazyRewritten.input[0]?.type !== 'message') throw new Error('Expected leading message');
    expect(lazyRewritten.input[0].role).toBe('user');
    expect(isLazyText(lazyRewritten.input[0].content)).toBe(true);

    // End-to-end check through composed OpenAI Responses route.
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-user-role',
        options: rewriteAllOptions,
      },
    });
    const captured: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const { response, bodyText } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        captured.push(payload);
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-user-role' }).map(e => ok(e)),
          },
        };
      },
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-user-role',
        stream: false,
        instructions: 'base rules',
        input: [
          { type: 'message', role: 'user', content: 'hello' },
          { type: 'message', role: 'developer', content: 'dev rules' },
        ],
      },
    }));
    expect(response.status, bodyText).toBe(200);
    expect(captured[0]?.instructions).toBe('');
    expect(captured[0]?.input).toEqual([
      { type: 'message', role: 'user', content: 'base rules' },
      { type: 'message', role: 'user', content: 'hello' },
      { type: 'message', role: 'user', content: 'dev rules' },
    ]);
  });

  it('rewrites reasoning effort none to enable_thinking: false when openaiResponsesDisableThinkingStyle is enable-thinking-false', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'qwen-responses',
        options: stubUpstreamOptions({ openaiResponsesDisableThinkingStyle: 'enable-thinking-false' }),
      },
    });
    const captured: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const { first, second } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        captured.push(payload);
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'qwen-responses' }).map(e => ok(e)),
          },
        };
      },
    }, async () => ({
      first: await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'qwen-responses',
          stream: false,
          reasoning: { effort: 'none', summary: 'auto' },
          input: 'hi',
        },
      }),
      second: await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'qwen-responses',
          stream: false,
          reasoning: { effort: 'high' },
          input: 'hi',
        },
      }),
    }));

    expect(first.response.status, first.bodyText).toBe(200);
    expect(second.response.status, second.bodyText).toBe(200);
    expect(captured[0]?.reasoning).toBeUndefined();
    expect((captured[0] as Record<string, unknown>)?.enable_thinking).toBe(false);
    expect(captured[1]?.reasoning).toEqual({ effort: 'high' });
    expect((captured[1] as Record<string, unknown>)?.enable_thinking).toBeUndefined();
  });
});
