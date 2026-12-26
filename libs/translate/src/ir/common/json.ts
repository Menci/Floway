import type { MaybeRaw } from '@floway-dev/json-shared';

// The JSON value shape, shared by complete JSON and output values that admit IRAbsent.
export type JSONValueOf<Extra> = Extra | null | boolean | MaybeRaw<number> | string | readonly JSONValueOf<Extra>[] | { readonly [key: string]: JSONValueOf<Extra> };

export type IRJSONValue = JSONValueOf<never>;

export type IRJSONObject = { readonly [key: string]: IRJSONValue };
