import type { TextValue } from './lazy-text.ts';

// Structural allowlist for spilling large JSON string leaves into `LazyText`.
// Evaluated strictly by container path from the root (object property names
// and array nesting), matching single-pass streaming JSON parsing where
// sibling keys such as `type` have no guaranteed wire order.
export type JsonSpillSchema =
  | true
  | {
    readonly text?: true;
    readonly items?: JsonSpillSchema;
    readonly fields?: Readonly<Record<string, JsonSpillSchema>>;
  };

export const canSpillStringAtSchema = (schema: JsonSpillSchema | undefined): boolean =>
  schema === true || (typeof schema === 'object' && schema.text === true);

export const spillSchemaForArrayItem = (schema: JsonSpillSchema | undefined): JsonSpillSchema | undefined =>
  typeof schema === 'object' ? schema.items : undefined;

export const spillSchemaForObjectField = (
  schema: JsonSpillSchema | undefined,
  key: string,
): JsonSpillSchema | undefined => {
  if (typeof schema !== 'object' || schema.fields === undefined) return undefined;
  return Object.hasOwn(schema.fields, key) ? schema.fields[key] : undefined;
};

type ApplySpillObjectFields<T extends object, Fields, TText extends TextValue> = {
  [K in keyof T]: K extends keyof Fields ? ApplySpillSchema<T[K], Fields[K], TText> : T[K];
};

type ApplySpillContainer<T, Schema, TText extends TextValue> = T extends readonly (infer Element)[]
  ? Schema extends { readonly items: infer ItemSchema } ? Array<ApplySpillSchema<Element, ItemSchema, TText>> : T
  : T extends object
    ? Schema extends { readonly fields: infer Fields } ? ApplySpillObjectFields<T, Fields, TText> : T
    : T;

// Type-level mirror of `JsonSpillSchema`: widens every string slot reachable by
// `Schema` to `TText` while leaving all other slots untouched. Pair two
// `expectTypeOf` checks (`ApplySpillSchema<Payload<string>, typeof SCHEMA>` vs
// `Payload<TextValue>` in both directions) to prove soundness and completeness
// at compile time.
export type ApplySpillSchema<T, Schema, TText extends TextValue = TextValue> = T extends null | undefined
  ? T
  : Schema extends true
    ? (T extends string ? T | TText : T)
    : Schema extends { readonly text: true }
      ? (T extends string ? T | TText : ApplySpillContainer<T, Schema, TText>)
      : ApplySpillContainer<T, Schema, TText>;
