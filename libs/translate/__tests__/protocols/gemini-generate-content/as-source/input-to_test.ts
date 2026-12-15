import { expect, test } from 'vitest';

import { readGeminiGenerateContentRequest } from '../../../../src/protocols/gemini-generate-content/as-source/input-to.ts';
import { TranslateInputException } from '../../../../src/shared/input-error.ts';
import { assertEquals } from '@floway-dev/test-utils';

test.each([
  ['LOW', 'low'],
  ['MEDIUM', 'medium'],
  ['HIGH', 'high'],
  ['XHIGH', 'xhigh'],
  ['EXTRA_HIGH', 'xhigh'],
  ['MAX', 'max'],
  ['MINIMAL', 'minimal'],
  ['THINKING_LEVEL_UNSPECIFIED', undefined],
  ['', ''],
  ['VENDOR_Turbo', 'VENDOR_Turbo'],
  ['Low', 'Low'],
] as const)('thinkingLevel %s maps to effort %s', (thinkingLevel, effort) => {
  assertEquals(readGeminiGenerateContentRequest({ contents: [], generationConfig: { thinkingConfig: { thinkingLevel } } }).request.settings.reasoning_effort, effort);
});

test('empty thoughts do not enter IR or split visible text', () => {
  const reading = readGeminiGenerateContentRequest({
    contents: [{
      role: 'model', parts: [
        { text: 'before' },
        { thought: true, text: '', thoughtSignature: 'opaque' },
        { text: 'after' },
        { thought: true, text: 'reasoning' },
        { text: 'answer' },
      ],
    }],
  });
  assertEquals(reading.turns[0].toIRInputTurns(), [{
    kind: 'assistant', items: [
      { type: 'message', content: [{ type: 'text', text: 'before' }, { type: 'text', text: 'after' }] },
      { type: 'reasoning', id: 'gemini_reasoning_0_3', summary: ['reasoning'] },
      { type: 'message', content: [{ type: 'text', text: 'answer' }] },
    ],
  }]);
});

test('serviceTier maps standard to IR service_tier default', () => {
  const reading = readGeminiGenerateContentRequest({
    contents: [],
    serviceTier: 'standard',
  });
  assertEquals(reading.request.settings.service_tier, 'default');
});

test.each(['model', 'function'] as const)('partitions dedicated functionResponse contents under role %s as client tool_result turns', role => {
  const reading = readGeminiGenerateContentRequest({
    contents: [
      { role: 'user', parts: [{ text: 'read hello.txt' }] },
      { role: 'model', parts: [{ functionCall: { id: 'call_1', name: 'read_file', args: { path: 'hello.txt' } } }] },
      { role: role as never, parts: [{ functionResponse: { id: 'call_1', name: 'read_file', response: { output: 'hi' } } }] },
    ],
  });
  expect(reading.turns).toHaveLength(3);
  assertEquals(reading.turns[1].toIRInputTurns(), [{
    kind: 'assistant',
    items: [{ type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"hello.txt"}' }],
  }]);
  assertEquals(reading.turns[2].toIRInputTurns(), [{
    kind: 'client',
    items: [{ type: 'tool_result', call_id: 'call_1', name: 'read_file', output: '{"output":"hi"}' }],
  }]);
});

test('still rejects mixed model content with functionResponse and non-functionResponse function role', () => {
  const mixed = readGeminiGenerateContentRequest({
    contents: [{
      role: 'model',
      parts: [
        { functionCall: { id: 'call_1', name: 'read_file', args: {} } },
        { functionResponse: { id: 'call_1', name: 'read_file', response: { output: 'hi' } } },
      ],
    }],
  });
  expect(() => mixed.turns[0].toIRInputTurns()).toThrow(TranslateInputException);

  const badFunctionRole = readGeminiGenerateContentRequest({
    contents: [{ role: 'function' as never, parts: [{ text: 'not a function response' }] }],
  });
  expect(() => badFunctionRole.turns[0].toIRInputTurns()).toThrow(TranslateInputException);
});

test.each([
  ['codeExecution', { codeExecution: {} }],
  ['googleSearch', { googleSearch: {} }],
  ['urlContext', { urlContext: {} }],
  ['googleMaps', { googleMaps: {} }],
  ['computerUse', { computerUse: { environment: 'ENVIRONMENT_BROWSER' } }],
  ['fileSearch', { fileSearch: { fileSearchStoreNames: ['stores/1'] } }],
] as const)('rejects untranslatable Gemini tool %s', (name, group) => {
  expect(() => readGeminiGenerateContentRequest({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [group as never],
  })).toThrow(new TranslateInputException(`Cannot translate Gemini GenerateContent tool '${name}'.`));
});

test.each([
  [['image']],
  [['TEXT', 'IMAGE']],
] as const)('rejects IMAGE responseModalities %j on chat translation', responseModalities => {
  expect(() => readGeminiGenerateContentRequest({
    contents: [{ role: 'user', parts: [{ text: 'draw a cat' }] }],
    generationConfig: { responseModalities: [...responseModalities] },
  })).toThrow(TranslateInputException);
});
