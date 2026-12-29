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
