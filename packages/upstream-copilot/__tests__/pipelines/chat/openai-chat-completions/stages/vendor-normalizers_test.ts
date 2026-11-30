import { describe, expect, test } from 'vitest';

import { normalizeDeepSeek } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/vendor-deepseek-normalize.ts';
import { normalizeKimi } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/vendor-kimi-normalize.ts';
import { normalizeMistral } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/vendor-mistral-normalize.ts';
import { normalizeQwen } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/vendor-qwen-normalize.ts';
import { inspectPipeline } from '../../../inspect.ts';
import type { OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { stubUpstreamModel } from '@floway-dev/test-utils';
import type { FlagId } from '@floway-dev/upstream';

const modelWithFlags = (...flags: FlagId[]) => stubUpstreamModel({
  endpoints: { openaiChatCompletions: {} },
  enabledFlags: new Set(flags),
});

describe('Copilot Chat Completions vendor normalizers', () => {
  test('normalizeDeepSeek rewrites disable sentinel, json_schema, assistant reasoning fields, and inbound reasoning/cache tokens', async () => {
    const chunk: OpenAIChatCompletionsStreamEvent = {
      id: 'ds_1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'deepseek-r1',
      choices: [{
        index: 0,
        delta: { role: 'assistant', reasoning_content: 'step 1' } as OpenAIChatCompletionsStreamEvent['choices'][number]['delta'],
        finish_reason: null,
      }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_cache_hit_tokens: 40,
        prompt_cache_miss_tokens: 60,
      } as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>,
    };

    const disabled = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.deepseek', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeDeepSeek, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: {
          model: 'deepseek-r1',
          reasoning_effort: 'none',
          response_format: { type: 'json_schema', json_schema: { name: 'out', schema: {} } },
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'ok', reasoning_text: 'thought', reasoning_opaque: 'sig' } as OpenAIChatCompletionsPayloadEx['messages'][number],
          ],
        },
        model: modelWithFlags('vendor-deepseek'),
      },
      ({ stream }) => ({ kind: 'stream', stream: stream([chunk]) }),
    );
    expect(disabled.payload).toMatchObject({
      thinking: { type: 'disabled' },
      response_format: { type: 'json_object' },
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'ok', reasoning_content: 'thought' },
      ],
    });
    expect(disabled.payload).not.toHaveProperty('reasoning_effort');
    expect(disabled.payload.messages[1]).not.toHaveProperty('reasoning_text');
    expect(disabled.payload.messages[1]).not.toHaveProperty('reasoning_opaque');

    expect(disabled.items[0]).toMatchObject({
      ok: true,
      value: {
        choices: [{ delta: { role: 'assistant', reasoning_text: 'step 1' } }],
        usage: { prompt_tokens_details: { cached_tokens: 40 } },
      },
    });
    if (disabled.items[0]?.ok) {
      expect(disabled.items[0].value.choices[0]?.delta).not.toHaveProperty('reasoning_content');
      expect(disabled.items[0].value.usage).not.toHaveProperty('prompt_cache_hit_tokens');
      expect(disabled.items[0].value.usage).not.toHaveProperty('prompt_cache_miss_tokens');
    }

    const nonDisable = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.deepseek.pass', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeDeepSeek, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'deepseek-r1', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' },
        model: modelWithFlags('vendor-deepseek'),
      },
    );
    expect(nonDisable.payload.reasoning_effort).toBe('high');
    expect(nonDisable.payload).not.toHaveProperty('thinking');
  });

  test('normalizeDeepSeek and normalizeKimi preserve partial usage without adding undefined own properties even when choices is absent', async () => {
    const deepseekChunk = {
      id: 'ds_partial',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'deepseek-r1',
      usage: {
        prompt_tokens: 100,
        prompt_cache_hit_tokens: 40,
      },
    } as unknown as OpenAIChatCompletionsStreamEvent;

    const ds = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.deepseek.partialUsage', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeDeepSeek, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'deepseek-r1', messages: [{ role: 'user', content: 'hi' }] },
        model: modelWithFlags('vendor-deepseek'),
      },
      ({ stream }) => ({ kind: 'stream', stream: stream([deepseekChunk]) }),
    );
    expect(ds.items[0]).toMatchObject({
      ok: true,
      value: { usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } } },
    });
    if (!ds.items[0]?.ok || !ds.items[0].value.usage) throw new Error('expected usage');
    expect(Object.hasOwn(ds.items[0].value.usage, 'completion_tokens')).toBe(false);
    expect(Object.hasOwn(ds.items[0].value.usage, 'total_tokens')).toBe(false);
    expect(Object.hasOwn(ds.items[0].value.usage, 'prompt_cache_hit_tokens')).toBe(false);

    const kimiChunk = {
      id: 'kimi_partial',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'kimi',
      choices: [],
      usage: {
        prompt_tokens: 80,
        cached_tokens: 15,
      },
    } as unknown as OpenAIChatCompletionsStreamEvent;

    const kimi = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.kimi.partialUsage', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeKimi, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'kimi', messages: [{ role: 'user', content: 'hi' }] },
        model: modelWithFlags('vendor-kimi'),
      },
      ({ stream }) => ({ kind: 'stream', stream: stream([kimiChunk]) }),
    );
    expect(kimi.items[0]).toMatchObject({
      ok: true,
      value: { usage: { prompt_tokens: 80, prompt_tokens_details: { cached_tokens: 15 } } },
    });
    if (!kimi.items[0]?.ok || !kimi.items[0].value.usage) throw new Error('expected usage');
    expect(Object.hasOwn(kimi.items[0].value.usage, 'completion_tokens')).toBe(false);
    expect(Object.hasOwn(kimi.items[0].value.usage, 'total_tokens')).toBe(false);
    expect(Object.hasOwn(kimi.items[0].value.usage, 'cached_tokens')).toBe(false);
  });

  test('normalizeQwen maps reasoning_effort=none to enable_thinking=false and leaves other efforts untouched', async () => {
    const off = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.qwen.off', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeQwen, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'qwen-3', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none' },
        model: modelWithFlags('vendor-qwen'),
      },
    );
    expect(off.payload).toMatchObject({ enable_thinking: false });
    expect(off.payload).not.toHaveProperty('reasoning_effort');

    const medium = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.qwen.medium', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeQwen, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'qwen-3', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'medium' },
        model: modelWithFlags('vendor-qwen'),
      },
    );
    expect(medium.payload.reasoning_effort).toBe('medium');
    expect(medium.payload).not.toHaveProperty('enable_thinking');
  });

  test('normalizeKimi lifts top-level cached_tokens and unwinds before DeepSeek on dual flags', async () => {
    const chunk: OpenAIChatCompletionsStreamEvent = {
      id: 'dual_1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'dual-model',
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        cached_tokens: 12,
        prompt_cache_hit_tokens: 66,
      } as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>,
    };

    const kimiOnly = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.kimi', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeKimi, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'kimi', messages: [{ role: 'user', content: 'hi' }] },
        model: modelWithFlags('vendor-kimi'),
      },
      ({ stream }) => ({ kind: 'stream', stream: stream([chunk]) }),
    );
    expect(kimiOnly.items[0]).toMatchObject({
      ok: true,
      value: { usage: { prompt_tokens_details: { cached_tokens: 12 } } },
    });
    if (kimiOnly.items[0]?.ok) {
      expect(kimiOnly.items[0].value.usage).not.toHaveProperty('cached_tokens');
    }

    // Pipeline order: normalizeDeepSeek -> normalizeKimi.
    // On response unwinding, Kimi writes 12 first and DeepSeek overwrites with 66.
    const dual = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.deepseekAndKimi', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeDeepSeek, normalizeKimi, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: { model: 'dual-model', messages: [{ role: 'user', content: 'hi' }] },
        model: modelWithFlags('vendor-deepseek', 'vendor-kimi'),
      },
      ({ stream }) => ({ kind: 'stream', stream: stream([chunk]) }),
    );
    expect(dual.items[0]).toMatchObject({
      ok: true,
      value: { usage: { prompt_tokens_details: { cached_tokens: 66 } } },
    });
  });

  test('normalizeMistral narrows request, stream_options, messages, tools, and tool_calls and handles null fields and prototype roles safely', async () => {
    const payload = {
      model: 'mistral-large',
      max_completion_tokens: 512,
      metadata: { user_id: 'secret-session' },
      stream_options: { include_usage: true, continuous_usage_stats: true },
      tools: [
        {
          type: 'function',
          extra_tool_key: true,
          function: { name: 'lookup', description: 'Lookup', parameters: {}, strict: true, extra_fn_key: 'drop' },
        },
      ],
      messages: [
        { role: 'system', content: 'sys', name: 'drop-sys-name' },
        {
          role: 'assistant',
          content: null,
          reasoning_content: 'drop-me',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              extra_call_key: 1,
              function: { name: 'lookup', arguments: '{}', extra_arg_key: 2 },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', name: 'lookup', content: 'ok', extra_tool_msg: true },
        { role: 'toString', content: 'unknown-prototype-role', extra: 1 },
      ],
    } as unknown as OpenAIChatCompletionsPayloadEx;

    const narrowed = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.mistral', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeMistral, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload,
        model: modelWithFlags('vendor-mistral'),
      },
    );

    expect(narrowed.payload).toEqual({
      model: 'mistral-large',
      max_tokens: 512,
      stream_options: { include_usage: true },
      tools: [
        { type: 'function', function: { name: 'lookup', description: 'Lookup', parameters: {}, strict: true } },
      ],
      messages: [
        { role: 'system', content: 'sys' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', name: 'lookup', content: 'ok' },
        { role: 'toString', content: 'unknown-prototype-role', extra: 1 },
      ],
    });

    const nullablePayload = {
      model: 'mistral-large',
      tools: null,
      stream_options: { continuous_usage_stats: true },
      messages: [
        { role: 'assistant', content: 'hi', tool_calls: null },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_null_fn', type: 'function', function: null, extra: 'drop' }],
        },
      ],
    } as unknown as OpenAIChatCompletionsPayloadEx;

    const safe = await inspectPipeline(
      'openaiChatCompletions',
      h => h.space.compose('test.mistral.nullable', {
        entry: h.entry,
        exit: h.exit,
        stages: [h.verifyCanary, normalizeMistral, h.injectCanary],
        ending: h.ending,
      }),
      {
        payload: nullablePayload,
        model: modelWithFlags('vendor-mistral'),
      },
    );
    expect(safe.payload).toEqual({
      model: 'mistral-large',
      tools: null,
      messages: [
        { role: 'assistant', content: 'hi', tool_calls: null },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_null_fn', type: 'function', function: null }] },
      ],
    });
    expect(safe.payload).not.toHaveProperty('stream_options');
  });
});
