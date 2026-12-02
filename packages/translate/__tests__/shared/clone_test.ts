import { expect, test } from 'vitest';

import { anthropicMessagesSettingsFromIR } from '../../src/protocols/anthropic-messages/as-target/input-from.ts';
import { readGeminiGenerateContentRequest } from '../../src/protocols/gemini-generate-content/as-source/input-to.ts';
import { geminiGenerateContentErrorFromEvent } from '../../src/protocols/gemini-generate-content/as-target/error.ts';
import { geminiGenerateContentPayloadFromIR } from '../../src/protocols/gemini-generate-content/as-target/input-from.ts';
import { readOpenAIChatCompletionsRequest } from '../../src/protocols/openai-chat-completions/as-source/input-to.ts';
import { cloneJsonValue } from '../../src/shared/clone.ts';
import { isRawNumber, parseJSONWithRawNumbers } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentRequest } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

test('cloneJsonValue deep-clones plain objects and arrays while preserving JSON.rawJSON leaves verbatim', () => {
  const input = parseJSONWithRawNumbers(
    '{"min":0.0,"max":1.0,"nested":[{"budget":2048.0}]}',
  ) as { min: unknown; max: unknown; nested: Array<{ budget: unknown }> };

  const cloned = cloneJsonValue(input);
  expect(cloned).not.toBe(input);
  expect(cloned.nested).not.toBe(input.nested);
  expect(cloned.nested[0]).not.toBe(input.nested[0]);
  expect(isRawNumber(cloned.min)).toBe(true);
  expect(isRawNumber(cloned.max)).toBe(true);
  expect(isRawNumber(cloned.nested[0]!.budget)).toBe(true);
  expect(JSON.stringify(cloned)).toBe('{"min":0.0,"max":1.0,"nested":[{"budget":2048.0}]}');
});

test('rawJSON numbers survive schema cloning, reasoning-budget translation, and Gemini error translation', () => {
  // Schema cloning through OpenAI Chat Completions source reading preserves rawJSON numbers.
  const chatPayload = parseJSONWithRawNumbers(JSON.stringify({
    model: 'gpt-test',
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{
      type: 'function',
      function: {
        name: 'score',
        parameters: { type: 'object', properties: { min: 0, max: 1 } },
      },
    }],
  }).replace('"min":0,"max":1', '"min":0.0,"max":1.0')) as OpenAIChatCompletionsPayloadEx;
  const chatReading = readOpenAIChatCompletionsRequest(chatPayload);
  const toolParams = chatReading.request.tools?.[0]?.type === 'function'
    ? chatReading.request.tools[0].parameters
    : undefined;
  expect(JSON.stringify(toolParams)).toBe('{"type":"object","properties":{"min":0.0,"max":1.0}}');

  // Gemini source reading with rawJSON thinkingBudget 0.0 and 2048.0 plus schema rawJSON numbers.
  const geminiZero = parseJSONWithRawNumbers(
    '{"model":"gemini-2.5-pro","contents":[{"role":"user","parts":[{"text":"hi"}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":0.0},"responseJsonSchema":{"type":"object","minimum":0.0,"maximum":1.0}}}',
  ) as GeminiGenerateContentRequest;
  const zeroReading = readGeminiGenerateContentRequest(geminiZero);
  expect(zeroReading.request.settings.reasoning_effort).toBe('none');
  expect(zeroReading.request.settings.reasoning_budget).toBeUndefined();
  expect(JSON.stringify(zeroReading.request.settings.output_format)).toBe(
    '{"type":"json_schema","schema":{"type":"object","minimum":0.0,"maximum":1.0},"name":"gemini_response"}',
  );

  const geminiPositive = parseJSONWithRawNumbers(
    '{"model":"gemini-2.5-pro","contents":[{"role":"user","parts":[{"text":"hi"}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":2048.0}}}',
  ) as GeminiGenerateContentRequest;
  const positiveReading = readGeminiGenerateContentRequest(geminiPositive);
  expect(isRawNumber(positiveReading.request.settings.reasoning_budget)).toBe(true);
  expect(JSON.stringify(anthropicMessagesSettingsFromIR(positiveReading.request.settings).thinking)).toBe(
    '{"type":"enabled","budget_tokens":2048.0}',
  );

  // Anthropic and Gemini target setting translation treat rawJSON 0.0 as disabled thinking.
  const rawZeroBudget = parseJSONWithRawNumbers('0.0') as number;
  expect(anthropicMessagesSettingsFromIR({
    model: 'claude-test',
    stream: true,
    reasoning_budget: rawZeroBudget,
  }).thinking).toEqual({ type: 'disabled' });

  const geminiTarget = geminiGenerateContentPayloadFromIR(
    { settings: { model: 'gemini-2.5-pro', stream: true, reasoning_budget: rawZeroBudget } },
    [],
    new Map(),
  );
  expect(geminiTarget.generationConfig?.thinkingConfig).toEqual({ thinkingBudget: 0 });

  // Gemini error translation reads rawJSON numeric `code` cleanly without failing typeof checks.
  const rawErrorEvent = parseJSONWithRawNumbers('{"error":{"code":429.0,"message":"quota exceeded"}}');
  const translatedError = geminiGenerateContentErrorFromEvent(rawErrorEvent);
  expect(translatedError.type).toBe('rate_limit_error');
  expect(translatedError.message).toBe('quota exceeded');
});

test('cloneJsonValue and readGeminiGenerateContentRequest preserve integer-named propertyOrdering order', () => {
  const ordered = new Proxy(
    { '1': { type: 'string' }, '2': { type: 'string' }, second: { type: 'string' } },
    { ownKeys: () => ['second', '2', '1'] },
  );
  const cloned = cloneJsonValue(ordered);
  expect(Object.keys(cloned)).toEqual(['second', '2', '1']);
  expect(JSON.stringify(cloned)).toBe('{"second":{"type":"string"},"2":{"type":"string"},"1":{"type":"string"}}');

  const geminiRequest: GeminiGenerateContentRequest = {
    model: 'gemini-2.5-pro',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: {
      responseSchema: {
        type: 'OBJECT',
        propertyOrdering: ['second', '2', '1'],
        properties: {
          '1': { type: 'STRING' },
          '2': { type: 'STRING' },
          second: { type: 'STRING' },
        },
      },
    },
  };
  const reading = readGeminiGenerateContentRequest(geminiRequest);
  const schema = reading.request.settings.output_format?.type === 'json_schema'
    ? reading.request.settings.output_format.schema
    : undefined;
  const props = schema && typeof schema === 'object' ? (schema as { properties?: Record<string, unknown> }).properties : undefined;
  expect(props).toBeDefined();
  expect(Object.keys(props!)).toEqual(['second', '2', '1']);
  expect(JSON.stringify(props)).toBe('{"second":{"type":"string"},"2":{"type":"string"},"1":{"type":"string"}}');
});
