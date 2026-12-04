import { expect, test } from 'vitest';

import { geminiFunctionParameters, geminiResponseSchema, geminiSchemaToJsonSchema } from '../../../../src/protocols/gemini-generate-content/as-source/schema.ts';
import { rawJSON } from '../../../../src/shared/json/raw-json.ts';

test('converts Google Schema validation keywords while preserving literal data', () => {
  const source = {
    type: 'OBJECT',
    propertyOrdering: ['names'],
    properties: {
      names: {
        type: 'ARRAY', minItems: '1',
        items: { type: 'STRING', nullable: true, example: { type: 'OBJECT' } },
      },
    },
  };
  expect(geminiSchemaToJsonSchema(source)).toEqual({
    type: 'object',
    properties: {
      names: {
        type: 'array', minItems: 1,
        items: { anyOf: [{ type: 'string', example: { type: 'OBJECT' } }, { type: 'null' }] },
      },
    },
  });
  expect(source.properties.names.items.nullable).toBe(true);
});

test('preserves explicitly supplied JSON Schema and unknown Google type values', () => {
  const schema = { type: 'object', properties: {} };
  expect(geminiFunctionParameters({ name: 'lookup', parametersJsonSchema: schema })).toEqual(schema);
  expect(geminiResponseSchema({ responseJsonSchema: schema })).toEqual(schema);
  expect(geminiSchemaToJsonSchema({ type: 'FUTURE_TYPE' })).toEqual({ type: 'FUTURE_TYPE' });
});

test('rejects mutually exclusive Gemini schema fields', () => {
  expect(() => geminiFunctionParameters({ name: 'lookup', parameters: { type: 'OBJECT' }, parametersJsonSchema: {} })).toThrow();
  expect(() => geminiResponseSchema({ responseSchema: { type: 'OBJECT' }, responseJsonSchema: {} })).toThrow();
});

test('raw JSON Schema outputs share immutable subtrees by identity, preserving own __proto__, rawJSON, and Proxy key order', () => {
  const rawLimit = rawJSON.rawJSON('9007199254740993');
  const orderedTarget = Object.freeze({ 1: { type: 'string' }, 2: { type: 'number', maximum: rawLimit } });
  const orderedProps = new Proxy(orderedTarget, {
    ownKeys: () => ['2', '1'],
  });
  const schema = JSON.parse('{"type":"object","__proto__":{"preserved":[2]}}') as Record<string, unknown>;
  schema.properties = orderedProps;
  Object.freeze(schema);

  const response = geminiResponseSchema({ responseJsonSchema: schema })!;
  const parameters = geminiFunctionParameters({ name: 'lookup', parametersJsonSchema: schema })!;

  expect(Object.is(response, schema)).toBe(true);
  expect(Object.is(parameters, schema)).toBe(true);
  expect(Object.is(response.properties, orderedProps)).toBe(true);
  expect(Object.is((response.properties as Record<string, Record<string, unknown>>)['2'].maximum, rawLimit)).toBe(true);
  expect(Object.hasOwn(response, '__proto__')).toBe(true);
  expect(Object.getPrototypeOf(response)).toBe(Object.prototype);
  expect(JSON.stringify(response)).toContain('"properties":{"2":{"type":"number","maximum":9007199254740993},"1":{"type":"string"}}');
});

test('frozen Google Schema translates without mutation while preserving rawJSON and Proxy fields by identity', () => {
  const rawExample = rawJSON.rawJSON('1e400');
  const exampleTarget = Object.freeze({ 1: 'first', 2: rawExample });
  const exampleProxy = new Proxy(exampleTarget, { ownKeys: () => ['2', '1'] });
  const propertyOrdering = ['2', '1'];
  Object.freeze(propertyOrdering);
  const source = Object.freeze({
    type: 'OBJECT',
    propertyOrdering,
    properties: Object.freeze({
      1: Object.freeze({ type: 'STRING' }),
      2: Object.freeze({ type: 'ARRAY', minItems: '9007199254740993', example: exampleProxy }),
    }),
  });

  const converted = geminiSchemaToJsonSchema(source);
  expect('propertyOrdering' in converted).toBe(false);
  const props = converted.properties as Record<string, Record<string, unknown>>;
  expect(Object.is(props['2'].example, exampleProxy)).toBe(true);
  expect(JSON.stringify(converted)).toBe('{"type":"object","properties":{"2":{"minItems":9007199254740993,"example":{"2":1e400,"1":"first"},"type":"array"},"1":{"type":"string"}}}');
});
