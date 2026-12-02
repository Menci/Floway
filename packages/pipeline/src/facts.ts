import { resourceOf } from './custody.ts';
import type { Secret } from './secret.ts';
import type { Facts, Handle } from './values.ts';

const TEST_MODE = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITEST === 'true';

const frozenHandleFree = new WeakSet<object>();

export const isObject = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

export const ownDataProperty = (target: object, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
};

const isNonemptyTypedArray = (object: object): boolean =>
  ArrayBuffer.isView(object) && !(object instanceof DataView) && object.byteLength > 0;

export const assertPlainRecord: (
  value: unknown,
  where: string,
  noun?: string,
) => asserts value is Record<string, unknown> = (value, where, noun = 'plain object') => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${where} must be a ${noun}`);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(`${where} must be a ${noun}`);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError(`${where} must not contain symbol keys`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      throw new TypeError(`${where} must not contain accessor property "${key}"`);
    }
  }
};

export const plainRecordEntries = (value: unknown, where: string, noun = 'plain object'): [string, unknown][] => {
  assertPlainRecord(value, where, noun);
  return Object.getOwnPropertyNames(value).map(key => [key, Object.getOwnPropertyDescriptor(value, key)!.value]);
};

type IsAny<T> = 0 extends (1 & T) ? true : false;

type CanCarryHandle<V> = IsAny<V> extends true
  ? false
  : [Extract<V, Handle>] extends [never]
      ? false
      : true;

type NonTraversableParent =
  | Handle
  | Secret<unknown>
  | ((...args: never[]) => unknown)
  | Date
  | RegExp
  | ArrayBufferView
  | ArrayBufferLike
  | ReadonlyMap<unknown, unknown>
  | ReadonlySet<unknown>
  | readonly unknown[];

type HandleTreeDepth = readonly [unknown, unknown, unknown, unknown];

type TraversableArm<V> =
  IsAny<V> extends true
    ? never
    : V extends NonTraversableParent
      ? never
      : V extends object
        ? V
        : never;

type UnionKeys<U> = U extends unknown ? keyof U & string : never;

type PropOfUnion<U, K extends string> =
  U extends unknown
    ? K extends keyof U ? U[K] : never
    : never;

type HandleEntryValue<V, Depth extends readonly unknown[]> =
  CanCarryHandle<V> extends true
    ? true
    : HandleTreeOf<V, Depth>;

type NonEmptyHandleTree<U, Depth extends readonly unknown[]> = {
  [K in UnionKeys<U>]: string extends K
    ? never
    : [HandleEntryValue<PropOfUnion<U, K>, Depth>] extends [never]
        ? never
        : { readonly [P in K]: HandleEntryValue<PropOfUnion<U, K>, Depth> }
          & {
            readonly [Q in Exclude<UnionKeys<U>, K> as string extends Q ? never : Q]?:
            HandleEntryValue<PropOfUnion<U, Q>, Depth>;
          };
}[UnionKeys<U>];

type HandleTreeOf<V, Depth extends readonly unknown[] = HandleTreeDepth> =
  Depth extends readonly [unknown, ...infer Rest]
    ? [TraversableArm<NonNullable<V>>] extends [never]
        ? never
        : NonEmptyHandleTree<TraversableArm<NonNullable<V>>, Rest>
    : never;

export type HandleTreeMap<Space> = {
  readonly [K in keyof Space]?: HandleTreeOf<Space[K]>;
};

export interface FactSpaceOptions<Rq, Rs> {
  readonly handles?: {
    readonly request?: HandleTreeMap<Rq>;
    readonly response?: HandleTreeMap<Rs>;
  };
}

export type HandleTreeNode = true | ReadonlyMap<string, HandleTreeNode>;
export type HandleTree = ReadonlyMap<string, HandleTreeNode>;

export interface SpaceHandles {
  readonly request: HandleTree;
  readonly response: HandleTree;
}

const EMPTY_TREE: HandleTree = new Map();

export const EMPTY_HANDLES: SpaceHandles = Object.freeze({
  request: EMPTY_TREE,
  response: EMPTY_TREE,
});

const parseHandleTree = (value: unknown, where: string): HandleTree => {
  const entries = plainRecordEntries(value, where, 'non-empty handle tree object');
  if (entries.length === 0) {
    throw new TypeError(`${where} must be a non-empty handle tree object`);
  }
  const tree = new Map<string, HandleTreeNode>();
  for (const [segment, child] of entries) {
    if (!segment) throw new TypeError(`${where} contains an empty path segment`);
    if (child === true) {
      tree.set(segment, true);
    } else if (typeof child === 'object' && child !== null && !Array.isArray(child)) {
      tree.set(segment, parseHandleTree(child, `${where}.${segment}`));
    } else {
      throw new TypeError(`${where}.${segment} must be true or a nested handle tree object`);
    }
  }
  return tree;
};

const parseDirectionHandles = (value: unknown, where: string): HandleTree => {
  const parsed = new Map<string, HandleTreeNode>();
  for (const [key, rawTree] of plainRecordEntries(value, where, 'handle tree map')) {
    if (!key) throw new TypeError(`${where} contains an empty fact key`);
    parsed.set(key, parseHandleTree(rawTree, `${where}["${key}"]`));
  }
  return parsed;
};

export const mergeHandleNodes = (base: HandleTreeNode, extra: HandleTreeNode, where: string): HandleTreeNode => {
  if (base === true && extra === true) return true;
  if (base instanceof Map && extra instanceof Map) return mergeHandleTrees(base, extra, where);
  throw new TypeError(`${where} conflicts between a leaf handle and a nested handle tree`);
};

export const mergeHandleTrees = (base: HandleTree, extra: HandleTree, where: string): HandleTree => {
  if (extra.size === 0) return base;
  if (base.size === 0) return extra;
  const merged = new Map<string, HandleTreeNode>(base);
  for (const [key, node] of extra) {
    const existing = merged.get(key);
    merged.set(key, existing === undefined ? node : mergeHandleNodes(existing, node, `${where}["${key}"]`));
  }
  return merged;
};

export const parseSpaceHandles = (
  options: FactSpaceOptions<object, object> | undefined,
  base: SpaceHandles = EMPTY_HANDLES,
): SpaceHandles => {
  if (options === undefined) return base;
  let rawHandles: unknown = undefined;
  for (const [key, value] of plainRecordEntries(options, 'defineFacts options', 'plain options object')) {
    if (key !== 'handles') throw new TypeError(`defineFacts options has unknown key "${key}"`);
    rawHandles = value;
  }
  if (rawHandles === undefined) return base;
  let requestExtra: HandleTree | undefined;
  let responseExtra: HandleTree | undefined;
  for (const [key, value] of plainRecordEntries(rawHandles, 'defineFacts handles', 'plain handles declaration')) {
    if (key === 'request') {
      if (value !== undefined) requestExtra = parseDirectionHandles(value, 'defineFacts handles.request');
    } else if (key === 'response') {
      if (value !== undefined) responseExtra = parseDirectionHandles(value, 'defineFacts handles.response');
    } else {
      throw new TypeError(`defineFacts handles has unknown direction "${key}"`);
    }
  }
  if (!requestExtra && !responseExtra) return base;
  return Object.freeze({
    request: requestExtra ? mergeHandleTrees(base.request, requestExtra, 'defineFacts handles.request') : base.request,
    response: responseExtra ? mergeHandleTrees(base.response, responseExtra, 'defineFacts handles.response') : base.response,
  });
};

// Returns true when `current` or a descendant holds a declared handle or closes
// a cycle along `active` so handle-bearing containers are never cached in
// `frozenHandleFree`.
const freezeSubtree = (
  current: object,
  node: HandleTreeNode | undefined,
  where: string,
  active: Set<object>,
): boolean => {
  if (frozenHandleFree.has(current)) return false;
  if (active.has(current)) return true;
  if (resourceOf(current)) {
    if (node === true) return true;
    throw new TypeError(`${where} contains an undeclared pipeline handle inside an opaque object`);
  }
  if (isNonemptyTypedArray(current)) {
    frozenHandleFree.add(current);
    return false;
  }

  const children = node instanceof Map ? node : undefined;
  let hasHandleOrCycle = false;
  active.add(current);
  try {
    for (const key of Reflect.ownKeys(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor) continue;
      if ('value' in descriptor) {
        const child = descriptor.value;
        if (!isObject(child)) continue;
        const childNode = typeof key === 'string' ? children?.get(key) : undefined;
        if (freezeSubtree(child, childNode, where, active)) hasHandleOrCycle = true;
      } else if (descriptor.get) {
        // Production custody scanning only reads own data properties, so
        // accessor properties can never satisfy a declared handle path.
        const child: unknown = descriptor.get.call(current);
        if (isObject(child) && freezeSubtree(child, undefined, where, active)) hasHandleOrCycle = true;
      }
    }
    if (current instanceof Map) {
      for (const [key, value] of current as Map<unknown, unknown>) {
        if (isObject(key) && freezeSubtree(key, undefined, where, active)) hasHandleOrCycle = true;
        if (isObject(value) && freezeSubtree(value, undefined, where, active)) hasHandleOrCycle = true;
      }
    } else if (current instanceof Set) {
      for (const value of current as Set<unknown>) {
        if (isObject(value) && freezeSubtree(value, undefined, where, active)) hasHandleOrCycle = true;
      }
    }
  } finally {
    active.delete(current);
  }
  Object.freeze(current);
  if (!hasHandleOrCycle) frozenHandleFree.add(current);
  return hasHandleOrCycle;
};

export const freeze = <T>(value: T): T => {
  if (!TEST_MODE || !isObject(value)) return value;
  freezeSubtree(value, undefined, 'Pipeline value', new Set());
  return value;
};

export const freezeFacts = (facts: Facts, where: string, handles: HandleTree): Facts => {
  assertPlainRecord(facts, where, 'plain fact dictionary');
  if (!TEST_MODE) return facts;

  for (const key of Object.getOwnPropertyNames(facts)) {
    const value = Object.getOwnPropertyDescriptor(facts, key)!.value;
    if (!isObject(value) || resourceOf(value)) continue;
    freezeSubtree(value, handles.get(key), where, new Set());
  }
  return Object.freeze(facts);
};
