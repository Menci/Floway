import { describe, expect, expectTypeOf, test } from 'vitest';

import {
  canonicalizeOpenAIResponsesPayload,
  type OPENAI_RESPONSES_ITEM_SPILL_SCHEMA,
  type OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesRequestPayloadEx,
} from '../src/openai-responses/index.ts';
import {
  createLazyText,
  type TextValue,
} from '@floway-dev/json-shared';

type ApplySpillObjectFields<T extends object, Fields> = {
  [K in keyof T]: K extends keyof Fields ? ApplySpillSchema<T[K], Fields[K]> : T[K];
};

type ApplySpillContainer<T, Schema> = T extends readonly (infer Element)[]
  ? Schema extends { readonly items: infer ItemSchema } ? Array<ApplySpillSchema<Element, ItemSchema>> : T
  : T extends object
    ? Schema extends { readonly fields: infer Fields } ? ApplySpillObjectFields<T, Fields> : T
    : T;

// Type-level mirror of `JsonSpillSchema`: widens every string slot reachable by
// `Schema` to `TextValue` while leaving all other slots untouched. Pair two
// `expectTypeOf` checks (`ApplySpillSchema<Payload<string>, typeof SCHEMA>` vs
// `Payload<TextValue>` in both directions) to prove soundness and completeness
// at compile time.
type ApplySpillSchema<T, Schema> = T extends null | undefined
  ? T
  : Schema extends true
    ? (T extends string ? T | TextValue : T)
    : Schema extends { readonly text: true }
      ? (T extends string ? T | TextValue : ApplySpillContainer<T, Schema>)
      : ApplySpillContainer<T, Schema>;

describe('protocol JsonSpillSchema bijective type alignment', () => {
  test('OpenAI Responses item and payload schemas match <TText> in both directions', () => {
    expectTypeOf<ApplySpillSchema<CanonicalOpenAIResponsesInputItem, typeof OPENAI_RESPONSES_ITEM_SPILL_SCHEMA>>()
      .toExtend<CanonicalOpenAIResponsesInputItem<TextValue>>();
    expectTypeOf<CanonicalOpenAIResponsesInputItem<TextValue>>()
      .toExtend<ApplySpillSchema<CanonicalOpenAIResponsesInputItem, typeof OPENAI_RESPONSES_ITEM_SPILL_SCHEMA>>();

    expectTypeOf<ApplySpillSchema<CanonicalOpenAIResponsesPayload, typeof OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA>>()
      .toExtend<CanonicalOpenAIResponsesPayload<TextValue>>();
    expectTypeOf<CanonicalOpenAIResponsesPayload<TextValue>>()
      .toExtend<ApplySpillSchema<CanonicalOpenAIResponsesPayload, typeof OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA>>();

    expectTypeOf<ApplySpillSchema<OpenAIResponsesRequestPayloadEx, typeof OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA>>()
      .toExtend<OpenAIResponsesRequestPayloadEx<TextValue>>();
    expectTypeOf<OpenAIResponsesRequestPayloadEx<TextValue>>()
      .toExtend<ApplySpillSchema<OpenAIResponsesRequestPayloadEx, typeof OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA>>();
  });
});

test('canonicalizeOpenAIResponsesPayload accepts LazyText in top-level input and shorthand EasyInputMessage', () => {
  const lazyVal = createLazyText([{
    kind: 'blob',
    blob: {
      fileKey: 'blobs/test.txt',
      encoding: 'utf8',
      rawByteLength: 10,
      textByteLength: 10,
      jsonEscapedByteLength: 10,
    },
  }]);

  const topLevel = canonicalizeOpenAIResponsesPayload({ model: 'gpt-5', input: lazyVal });
  expect('error' in topLevel).toBe(false);
  if (!('error' in topLevel)) {
    expect(topLevel.payload.input).toEqual([{ type: 'message', role: 'user', content: lazyVal }]);
  }

  const shorthand = canonicalizeOpenAIResponsesPayload({
    model: 'gpt-5',
    input: [
      { role: 'user', content: lazyVal },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: lazyVal },
          { type: 'input_image', image_url: lazyVal },
        ],
      },
    ],
  });
  expect('error' in shorthand).toBe(false);
  if (!('error' in shorthand)) {
    expect(shorthand.payload.input).toHaveLength(2);
    expect(shorthand.payload.input[0]!.type).toBe('message');
    expect(shorthand.payload.input[1]!.type).toBe('message');
  }
});
