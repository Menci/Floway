import { describe, expect, test, vi } from 'vitest';

import {
  normalizeOpenAIChatCompletionsUsageEvent,
  normalizeOpenAIChatCompletionsUsageObject,
  normalizeOpenAIResponsesResultUsage,
  normalizeOpenAIResponsesUsageEvent,
  normalizeOpenAIResponsesUsageObject,
  type NormalizeOpenAIUsageOptions,
} from '../../../../../../src/data-plane/pipelines/common/lib/usage-normalization.ts';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type {
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

const defaultOptions = (overrides?: Partial<NormalizeOpenAIUsageOptions>): NormalizeOpenAIUsageOptions => ({
  declaredExclusive: false,
  identity: 'up_test/gpt-5',
  warn: () => undefined,
  ...overrides,
});

describe('OpenAI usage normalization', () => {
  test('normalizes DeepSeek prompt_cache_hit_tokens, Kimi cached_tokens, and Copilot flat reasoning_tokens', () => {
    const deepseek = normalizeOpenAIChatCompletionsUsageObject(
      {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_cache_hit_tokens: 60,
        prompt_cache_miss_tokens: 40,
      },
      defaultOptions(),
    );
    expect(deepseek).toMatchObject({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 60 },
    });

    const kimi = normalizeOpenAIChatCompletionsUsageObject(
      {
        prompt_tokens: 80,
        completion_tokens: 10,
        total_tokens: 90,
        cached_tokens: 30,
      },
      defaultOptions(),
    );
    expect(kimi).toMatchObject({
      prompt_tokens: 80,
      prompt_tokens_details: { cached_tokens: 30 },
    });

    const copilot = normalizeOpenAIChatCompletionsUsageObject(
      {
        prompt_tokens: 50,
        completion_tokens: 25,
        total_tokens: 75,
        reasoning_tokens: 15,
      },
      defaultOptions(),
    );
    expect(copilot).toMatchObject({
      completion_tokens: 25,
      completion_tokens_details: { reasoning_tokens: 15 },
    });
  });

  test('splits a combined choices + usage chunk into a content chunk followed by a choices: [] usage chunk', () => {
    const chunk: OpenAIChatCompletionsStreamEvent = {
      id: 'cmpl_split',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-5',
      choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_tokens_details: { cached_tokens: 20 },
      },
    };

    const chunks = normalizeOpenAIChatCompletionsUsageEvent(chunk, defaultOptions());
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({
      choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }],
    });
    expect('usage' in chunks[0]!).toBe(false);
    expect(chunks[1]).toMatchObject({
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_tokens_details: { cached_tokens: 20 },
      },
    });
  });

  test('normalizes OpenAI Responses cache_creation_input_tokens and folds exclusive cached tokens when declared', () => {
    const exclusiveOpts = defaultOptions({ declaredExclusive: true });
    const rawUsage = {
      input_tokens: 40,
      output_tokens: 10,
      total_tokens: 110,
      input_tokens_details: {
        cached_tokens: 40,
        cache_creation_input_tokens: 20,
      },
    };

    const normalized = normalizeOpenAIResponsesUsageObject(rawUsage, exclusiveOpts);
    expect(normalized).toMatchObject({
      input_tokens: 100,
      output_tokens: 10,
      total_tokens: 110,
      input_tokens_details: { cached_tokens: 40, cache_write_tokens: 20 },
    });

    const result: OpenAIResponsesResultEx = {
      id: 'resp_1',
      object: 'response',
      created_at: 1,
      model: 'gpt-5',
      status: 'completed',
      output: [],
      incomplete_details: null,
      error: null,
      usage: rawUsage as unknown as NonNullable<OpenAIResponsesResultEx['usage']>,
    };
    expect(normalizeOpenAIResponsesResultUsage(result, exclusiveOpts).usage).toMatchObject({
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 40, cache_write_tokens: 20 },
    });

    const event: OpenAIResponsesStreamEventEx = {
      type: 'response.completed',
      sequence_number: 5,
      response: result,
    };
    const normalizedEvent = normalizeOpenAIResponsesUsageEvent(event, exclusiveOpts);
    expect(normalizedEvent).toMatchObject({
      type: 'response.completed',
      response: {
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 40, cache_write_tokens: 20 },
        },
      },
    });
  });

  test('logs a warning and degrades safely without throwing RangeError when cached tokens exceed prompt_tokens', () => {
    const warn = vi.fn();
    const inconsistent = normalizeOpenAIChatCompletionsUsageObject(
      {
        prompt_tokens: 50,
        completion_tokens: 10,
        total_tokens: 60,
        prompt_tokens_details: { cached_tokens: 80 },
      },
      {
        declaredExclusive: false,
        identity: 'up_weird/model-x',
        warn,
      },
    );

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('up_weird/model-x');
    expect(inconsistent.prompt_tokens).toBeGreaterThanOrEqual(80);
    expect(inconsistent.prompt_tokens_details).toMatchObject({ cached_tokens: 80 });
  });
});
