import { afterEach, test, vi } from 'vitest';

import { buildCustomToolInputSchema, unwrapCustomToolInput } from '../../src/common/custom-tool.ts';
import { assertEquals } from '@floway-dev/test-utils';

afterEach(() => { vi.restoreAllMocks(); });

test('buildCustomToolInputSchema embeds syntax-labeled grammar hints and omits empty descriptions', () => {
  assertEquals(buildCustomToolInputSchema(), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string' } },
  });
  assertEquals(buildCustomToolInputSchema({ type: 'text' }), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string' } },
  });
  assertEquals(buildCustomToolInputSchema({ type: 'grammar', syntax: 'lark', definition: 'start: /.+/' }), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string', description: 'Lark grammar: start: /.+/' } },
  });
  assertEquals(buildCustomToolInputSchema({ type: 'grammar', syntax: 'regex', definition: '^[a-z]+$' }), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string', description: 'Regex: ^[a-z]+$' } },
  });
  assertEquals(buildCustomToolInputSchema({ type: 'grammar', syntax: 'ebnf', definition: 'expr = "x"' }), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string', description: 'Grammar (ebnf): expr = "x"' } },
  });
  assertEquals(buildCustomToolInputSchema({ type: 'grammar', syntax: 'lark', definition: '' }), {
    type: 'object',
    additionalProperties: false,
    required: ['input'],
    properties: { input: { type: 'string' } },
  });
});

test('unwrapCustomToolInput extracts string input and falls back to raw text for malformed wrappers', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  assertEquals(unwrapCustomToolInput(''), '');
  assertEquals(unwrapCustomToolInput('{"input":"echo hi\\n"}'), 'echo hi\n');
  assertEquals(unwrapCustomToolInput('{"input":""}'), '');
  assertEquals(unwrapCustomToolInput('not json'), 'not json');
  assertEquals(unwrapCustomToolInput('{"command":"echo hi"}'), '{"command":"echo hi"}');
  assertEquals(unwrapCustomToolInput('{"input":123}'), '{"input":123}');
});
