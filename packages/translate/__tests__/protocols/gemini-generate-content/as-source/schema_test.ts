import { expect, test } from 'vitest';

import { routeGeminiGenerateContentViaOpenAIResponses } from '../../../../src/index.ts';
import { readGeminiGenerateContentRequest } from '../../../../src/protocols/gemini-generate-content/as-source/input-to.ts';
import { geminiFunctionParameters, geminiResponseSchema, geminiSchemaToJsonSchema } from '../../../../src/protocols/gemini-generate-content/as-source/schema.ts';
import { TranslateInputException } from '../../../../src/shared/input-error.ts';
import { createTestSidecarCodec } from '../../../round-trip/sidecar-codec.ts';
import { expectTrip } from '../../../trip.ts';
import { isRawNumber, parseJSONWithRawNumbers } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentFunctionDeclaration, GeminiGenerateContentGenerationConfig, GeminiGenerateContentRequest } from '@floway-dev/protocols/gemini-generate-content';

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
  expect(geminiFunctionParameters({ name: 'lookup', parametersJsonSchema: schema })).toBe(schema);
  expect(geminiResponseSchema({ responseJsonSchema: schema })).toBe(schema);
  expect(geminiSchemaToJsonSchema({ type: 'FUTURE_TYPE' })).toEqual({ type: 'FUTURE_TYPE' });
});

test('rejects mutually exclusive Gemini schema fields', () => {
  expect(() => geminiFunctionParameters({ name: 'lookup', parameters: { type: 'OBJECT' }, parametersJsonSchema: {} })).toThrow();
  expect(() => geminiResponseSchema({ responseSchema: { type: 'OBJECT' }, responseJsonSchema: {} })).toThrow();
});

test('rejects JSON.rawJSON numeric leaves passed as parametersJsonSchema or responseJsonSchema', () => {
  const rawParamsDecl = parseJSONWithRawNumbers('{"name":"lookup","parametersJsonSchema":9007199254740993}') as GeminiGenerateContentFunctionDeclaration;
  expect(isRawNumber(rawParamsDecl.parametersJsonSchema)).toBe(true);
  expect(() => geminiFunctionParameters(rawParamsDecl)).toThrow(TranslateInputException);

  const rawResponseConfig = parseJSONWithRawNumbers('{"responseJsonSchema":9007199254740993}') as GeminiGenerateContentGenerationConfig;
  expect(isRawNumber(rawResponseConfig.responseJsonSchema)).toBe(true);
  expect(() => geminiResponseSchema(rawResponseConfig)).toThrow(TranslateInputException);
});

test('shares immutable JSON Schema subtrees directly by identity, preserving JSON.rawJSON leaves, own __proto__, and integer-named propertyOrdering', async () => {
  const rawSchema = parseJSONWithRawNumbers(
    '{"type":"object","properties":{"big":{"const":900719925474099312345,"default":1.0}},"__proto__":{"preserved":[2]}}',
  ) as Record<string, unknown>;
  const responseSchema = geminiResponseSchema({ responseJsonSchema: rawSchema })!;
  const paramSchema = geminiFunctionParameters({ name: 'lookup', parametersJsonSchema: rawSchema })!;

  expect(responseSchema).toBe(rawSchema);
  expect(paramSchema).toBe(rawSchema);
  expect(Object.hasOwn(responseSchema, '__proto__')).toBe(true);
  expect(Object.getPrototypeOf(responseSchema)).toBe(Object.prototype);
  expect(JSON.stringify(responseSchema)).toBe(
    '{"type":"object","properties":{"big":{"const":900719925474099312345,"default":1.0}},"__proto__":{"preserved":[2]}}',
  );

  const rawDefault = parseJSONWithRawNumbers('900719925474099312345');
  const geminiRequest: GeminiGenerateContentRequest = {
    model: 'gemini-2.5-pro',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{
      functionDeclarations: [{
        name: 'lookup',
        parametersJsonSchema: rawSchema,
      }],
    }],
    generationConfig: {
      responseSchema: {
        type: 'OBJECT',
        propertyOrdering: ['second', '2', '1'],
        properties: {
          '1': { type: 'STRING', default: rawDefault },
          '2': { type: 'STRING' },
          second: { type: 'STRING' },
        },
      },
    },
  };

  const reading = readGeminiGenerateContentRequest(geminiRequest);
  const readOutputSchema = reading.request.settings.output_format?.type === 'json_schema'
    ? reading.request.settings.output_format.schema
    : undefined;
  const readProps = readOutputSchema && typeof readOutputSchema === 'object'
    ? (readOutputSchema as { properties?: Record<string, { default?: unknown }> }).properties
    : undefined;
  expect(readProps).toBeDefined();
  expect(Object.keys(readProps!)).toEqual(['second', '2', '1']);
  expect(readProps!['1']?.default).toBe(rawDefault);
  expect(isRawNumber(readProps!['1']?.default)).toBe(true);
  expect(JSON.stringify(readProps)).toBe(
    '{"second":{"type":"string"},"2":{"type":"string"},"1":{"default":900719925474099312345,"type":"string"}}',
  );

  const trip = expectTrip(await routeGeminiGenerateContentViaOpenAIResponses(geminiRequest, {
    sidecarCodec: createTestSidecarCodec('schema-identity'),
  }));
  const targetFormat = trip.target.text?.format;
  const targetSchema = targetFormat && 'schema' in targetFormat ? targetFormat.schema as { properties?: Record<string, { default?: unknown }> } : undefined;
  expect(targetSchema).toBeDefined();
  expect(Object.keys(targetSchema!.properties!)).toEqual(['second', '2', '1']);
  expect(targetSchema!.properties!['1']?.default).toBe(rawDefault);
  expect(JSON.stringify(targetSchema!.properties)).toBe(
    '{"second":{"type":"string"},"2":{"type":"string"},"1":{"default":900719925474099312345,"type":"string"}}',
  );
  const targetTool = trip.target.tools?.[0];
  expect(targetTool && 'parameters' in targetTool ? targetTool.parameters : undefined).toEqual(rawSchema);
  expect(
    targetTool && 'parameters' in targetTool
      ? (targetTool.parameters as { properties?: unknown }).properties
      : undefined,
  ).toBe(rawSchema.properties);

  const jsonSchemaTrip = expectTrip(await routeGeminiGenerateContentViaOpenAIResponses({
    model: 'gemini-2.5-pro',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { responseJsonSchema: rawSchema },
  }, {
    sidecarCodec: createTestSidecarCodec('json-schema-identity'),
  }));
  const jsonTargetFormat = jsonSchemaTrip.target.text?.format;
  expect(jsonTargetFormat && 'schema' in jsonTargetFormat ? jsonTargetFormat.schema : undefined).toBe(rawSchema);
});
