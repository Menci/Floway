import { plainRecordEntries } from './facts.ts';
import type { Facts } from './values.ts';

declare const slotBrand: unique symbol;
declare const missingTypeArg: unique symbol;
declare const continuationResult: unique symbol;

type MissingTypeArg = { readonly [missingTypeArg]: 'Missing explicit type argument <T>' };

export type ContinuationResult = { readonly [continuationResult]: true };

export type ExactEqual<A, B> =
  (<U>() => U extends A ? 1 : 2) extends (<U>() => U extends B ? 1 : 2) ? true : false;

export interface RequiredSlot<T> {
  readonly [slotBrand]: { readonly kind: 'required'; readonly type: (value: T) => T };
}

export interface OptionalSlot<T> {
  readonly [slotBrand]: { readonly kind: 'optional'; readonly type: (value: T) => T };
}

export type FactSlot<T = unknown> = RequiredSlot<T> | OptionalSlot<T>;

type AnySlot =
  | { readonly [slotBrand]: { readonly kind: 'required'; readonly type: (value: never) => unknown } }
  | { readonly [slotBrand]: { readonly kind: 'optional'; readonly type: (value: never) => unknown } };

const slotKinds = new WeakMap<object, boolean>();
const requiredMarker = Object.freeze({});
const optionalMarker = Object.freeze({});
slotKinds.set(requiredMarker, true);
slotKinds.set(optionalMarker, false);

export const required = <T = MissingTypeArg>(): RequiredSlot<NoInfer<T>> =>
  requiredMarker as unknown as RequiredSlot<NoInfer<T>>;

export const optional = <T = MissingTypeArg>(): OptionalSlot<NoInfer<T>> =>
  optionalMarker as unknown as OptionalSlot<NoInfer<T>>;

export type KeyMap = Readonly<Record<string, AnySlot>>;
export type EmptyKeyMap = Record<never, never>;

type SlotValue<S> = S extends { readonly [slotBrand]: { readonly type: (value: infer T) => infer _ } } ? T : never;

export type CheckedKeyMap<Space, M> = {
  readonly [K in keyof M]: K extends keyof Space
    ? ExactEqual<SlotValue<M[K]>, Space[K]> extends true
      ? FactSlot<Space[K]>
      : ['Type argument mismatch with FactSpace', { readonly expected: Space[K]; readonly actual: SlotValue<M[K]> }]
    : never;
};

export type CheckedSpaceFreeKeyMap<M> = {
  readonly [K in keyof M]: ExactEqual<SlotValue<M[K]>, MissingTypeArg> extends true
    ? ['Missing explicit type argument <T> on required<T>() or optional<T>()']
    : M[K] extends AnySlot
      ? M[K]
      : never;
};

export type RequiredKeysOfMap<M> = {
  [K in keyof M]-?: M[K] extends { readonly [slotBrand]: { readonly kind: 'required' } } ? K : never;
}[keyof M] & string;

type OptionalKeysOfMap<M> = {
  [K in keyof M]-?: M[K] extends { readonly [slotBrand]: { readonly kind: 'optional' } } ? K : never;
}[keyof M] & string;

export type FactShapeFromMap<Space, M> = {
  readonly [K in RequiredKeysOfMap<M> & keyof Space]-?: Space[K];
} & {
  readonly [K in OptionalKeysOfMap<M> & keyof Space]?: Space[K];
};

export type OwnFactShapeFromMap<M> = {
  readonly [K in RequiredKeysOfMap<M>]-?: SlotValue<M[K]>;
} & {
  readonly [K in OptionalKeysOfMap<M>]?: SlotValue<M[K]>;
};

export type ValuesOfMap<Space, M> = {
  readonly [K in keyof M & keyof Space]: Space[K];
};

export type OwnValuesOfMap<M> = {
  readonly [K in keyof M]: SlotValue<M[K]>;
};

export type RequiredValuesOfMap<Space, M> = {
  readonly [K in RequiredKeysOfMap<M> & keyof Space]: Space[K];
};

export type OptionalValuesOfMap<Space, M> = {
  readonly [K in OptionalKeysOfMap<M> & keyof Space]: Space[K];
};

export type OwnRequiredValuesOfMap<M> = {
  readonly [K in RequiredKeysOfMap<M>]: SlotValue<M[K]>;
};

export type OwnOptionalValuesOfMap<M> = {
  readonly [K in OptionalKeysOfMap<M>]: SlotValue<M[K]>;
};

export type EdgeHandoff<FromSpace, ToSpace, N, P, C extends string> = {
  readonly [K in (RequiredKeysOfMap<P> | (OptionalKeysOfMap<P> & Exclude<RequiredKeysOfMap<N>, C>)) & keyof ToSpace]-?: ToSpace[K];
} & {
  readonly [K in Exclude<OptionalKeysOfMap<P>, Exclude<RequiredKeysOfMap<N>, C>> & keyof ToSpace]?: ToSpace[K];
} & {
  readonly [K in Exclude<RequiredKeysOfMap<N>, C | keyof P> & keyof FromSpace]-?: FromSpace[K];
} & {
  readonly [K in (Exclude<OptionalKeysOfMap<N>, C | keyof P> | C) & keyof FromSpace]?: K extends C ? never : FromSpace[K];
};

export type OwnEdgeHandoff<N, P, C extends string> = {
  readonly [K in RequiredKeysOfMap<P>]-?: SlotValue<P[K]>;
} & {
  readonly [K in OptionalKeysOfMap<P> & Exclude<RequiredKeysOfMap<N>, C>]-?:
  K extends keyof N ? SlotValue<N[K]> | SlotValue<P[K]> : SlotValue<P[K]>;
} & {
  readonly [K in Exclude<OptionalKeysOfMap<P>, Exclude<RequiredKeysOfMap<N>, C>>]?:
  K extends Exclude<OptionalKeysOfMap<N>, C> ? SlotValue<N[K]> | SlotValue<P[K]> : SlotValue<P[K]>;
} & {
  readonly [K in Exclude<RequiredKeysOfMap<N>, C | keyof P>]-?: SlotValue<N[K]>;
} & {
  readonly [K in Exclude<OptionalKeysOfMap<N>, C | keyof P> | C]?: K extends C ? never : K extends keyof N ? SlotValue<N[K]> : never;
};

export interface RawSide {
  readonly needs?: KeyMap;
  readonly provides?: KeyMap;
  readonly consumes?: readonly string[];
}

export interface RawIntoRequestSide {
  readonly needs?: never;
  readonly provides?: KeyMap;
  readonly consumes?: readonly string[];
}

export interface RawThrough {
  readonly request?: RawSide;
  readonly response?: RawSide;
}

export type SideNeeds<S> = S extends { readonly needs: infer M extends KeyMap } ? M : EmptyKeyMap;
export type SideProvides<S> = S extends { readonly provides: infer M extends KeyMap } ? M : EmptyKeyMap;
export type SideConsumes<S> = S extends { readonly consumes: infer C extends readonly string[] } ? C[number] & string : never;

export type ThroughRequest<D> = D extends { readonly request: infer S extends RawSide } ? S : EmptyKeyMap;
export type ThroughResponse<D> = D extends { readonly response: infer S extends RawSide } ? S : EmptyKeyMap;

export type Keys = ReadonlyMap<string, boolean>;

export interface ParsedHandoff {
  readonly provides: Keys;
  readonly consumes: ReadonlySet<string>;
}

export interface ParsedSide extends ParsedHandoff {
  readonly needs: Keys;
}

export interface ParsedThrough {
  readonly request: ParsedSide;
  readonly response: ParsedSide;
}

export interface ParsedIntoEdge {
  readonly request: ParsedHandoff;
  readonly response: ParsedSide;
}

const EMPTY_KEYS: Keys = new Map();
const EMPTY_CONSUMES: ReadonlySet<string> = new Set();

export const parseKeyMap = (map: KeyMap, where: string): Keys => {
  const parsed = new Map<string, boolean>();
  for (const [key, slot] of plainRecordEntries(map, where, 'key declaration map')) {
    if (!key) throw new TypeError(`${where} contains an empty key`);
    const isRequired = typeof slot === 'object' && slot !== null ? slotKinds.get(slot) : undefined;
    if (isRequired === undefined) {
      throw new TypeError(`${where} key "${key}" must use required<T>() or optional<T>()`);
    }
    parsed.set(key, isRequired);
  }
  return parsed;
};

const parseConsumes = (keys: readonly string[], where: string): ReadonlySet<string> => {
  if (!Array.isArray(keys)) throw new TypeError(`${where} must be an array of key names`);
  const parsed = new Set<string>();
  for (const key of keys) {
    if (typeof key !== 'string' || !key || parsed.has(key)) {
      throw new TypeError(`${where} contains an invalid or repeated key "${String(key)}"`);
    }
    parsed.add(key);
  }
  return parsed;
};

const checkDisjoint = (provides: Keys, consumes: ReadonlySet<string>, where: string): void => {
  for (const key of consumes) {
    if (provides.has(key)) throw new TypeError(`${where} both consumes and provides "${key}"`);
  }
};

export const parseSide = (side: RawSide | undefined, where: string): ParsedSide => {
  if (side === undefined) return { needs: EMPTY_KEYS, provides: EMPTY_KEYS, consumes: EMPTY_CONSUMES };
  let rawNeeds: unknown = undefined;
  let rawProvides: unknown = undefined;
  let rawConsumes: unknown = undefined;
  for (const [key, value] of plainRecordEntries(side, where, 'side declaration')) {
    if (key === 'needs') rawNeeds = value;
    else if (key === 'provides') rawProvides = value;
    else if (key === 'consumes') rawConsumes = value;
    else throw new TypeError(`${where} has unknown key "${key}"`);
  }
  const needs = rawNeeds === undefined ? EMPTY_KEYS : parseKeyMap(rawNeeds as KeyMap, `${where} needs`);
  const provides = rawProvides === undefined ? EMPTY_KEYS : parseKeyMap(rawProvides as KeyMap, `${where} provides`);
  const consumes = rawConsumes === undefined ? EMPTY_CONSUMES : parseConsumes(rawConsumes as readonly string[], `${where} consumes`);
  checkDisjoint(provides, consumes, where);
  return { needs, provides, consumes };
};

export const parseIntoRequestSide = (side: RawIntoRequestSide | undefined, where: string): ParsedHandoff => {
  if (side === undefined) return { provides: EMPTY_KEYS, consumes: EMPTY_CONSUMES };
  let rawProvides: unknown = undefined;
  let rawConsumes: unknown = undefined;
  for (const [key, value] of plainRecordEntries(side, where, 'into request declaration')) {
    if (key === 'needs') {
      throw new TypeError(`${where} must not declare "needs"; declare request inputs on top-level request.needs`);
    }
    if (key === 'provides') rawProvides = value;
    else if (key === 'consumes') rawConsumes = value;
    else throw new TypeError(`${where} has unknown key "${key}"`);
  }
  const provides = rawProvides === undefined ? EMPTY_KEYS : parseKeyMap(rawProvides as KeyMap, `${where} provides`);
  const consumes = rawConsumes === undefined ? EMPTY_CONSUMES : parseConsumes(rawConsumes as readonly string[], `${where} consumes`);
  checkDisjoint(provides, consumes, where);
  return { provides, consumes };
};

export const parseThrough = (declaration: RawThrough, where: string): ParsedThrough => {
  let rawRequest: unknown = undefined;
  let rawResponse: unknown = undefined;
  for (const [key, value] of plainRecordEntries(declaration, `${where} through`, 'through declaration')) {
    if (key === 'request') rawRequest = value;
    else if (key === 'response') rawResponse = value;
    else throw new TypeError(`${where} through has unknown key "${key}"`);
  }
  return {
    request: parseSide(rawRequest as RawSide | undefined, `${where} request`),
    response: parseSide(rawResponse as RawSide | undefined, `${where} response`),
  };
};

export const requireKeys = (facts: Facts, keys: Keys, where: string): void => {
  for (const [key, isRequired] of keys) {
    if (isRequired && !Object.hasOwn(facts, key)) throw new TypeError(`${where} is missing "${key}"`);
  }
};

const checkExactKeys = (facts: Facts, keys: Keys, where: string, verb: 'received' | 'returned'): void => {
  requireKeys(facts, keys, where);
  for (const key of Object.getOwnPropertyNames(facts)) {
    if (!keys.has(key)) throw new TypeError(`${where} ${verb} undeclared "${key}"`);
  }
};

export const checkEntry = (facts: Facts, keys: Keys, where: string): void =>
  checkExactKeys(facts, keys, where, 'received');

export const checkExit = (facts: Facts, keys: Keys, where: string): void =>
  checkExactKeys(facts, keys, where, 'returned');

export const checkHandoff = (before: Facts, after: Facts, declaration: ParsedHandoff, where: string): void => {
  requireKeys(after, declaration.provides, where);
  for (const key of declaration.consumes) {
    if (Object.hasOwn(after, key)) throw new TypeError(`${where} must consume "${key}"`);
  }
  for (const key of Object.getOwnPropertyNames(before)) {
    if (declaration.consumes.has(key)) continue;
    if (!Object.hasOwn(after, key) || (!declaration.provides.has(key) && !Object.is(before[key], after[key]))) {
      throw new TypeError(`${where} removed or changed undeclared "${key}"`);
    }
  }
  for (const key of Object.getOwnPropertyNames(after)) {
    if (!Object.hasOwn(before, key) && !declaration.provides.has(key)) {
      throw new TypeError(`${where} added undeclared "${key}"`);
    }
  }
};
