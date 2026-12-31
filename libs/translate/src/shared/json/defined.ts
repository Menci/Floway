type DefinedFields<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

// Optional wire fields must be absent when unset. Preserve explicit nulls, false and zero.
export const definedFields = <T extends Record<string, unknown>>(fields: T): DefinedFields<T> =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as DefinedFields<T>;
