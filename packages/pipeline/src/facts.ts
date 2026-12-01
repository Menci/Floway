import { resourceOf } from './custody.ts';
import type { Secret } from './secret.ts';
import type { Facts, Handle } from './values.ts';

const TEST_MODE = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITEST === 'true';

const frozenHandleFree = new WeakSet<object>();

export const isObject = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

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

type HandlePathDepth = readonly [unknown, unknown, unknown, unknown];

type HandlePathsOf<V, Depth extends readonly unknown[] = HandlePathDepth> =
  Depth extends readonly [unknown, ...infer Rest]
    ? V extends unknown
      ? NonNullable<V> extends infer U
        ? [U] extends [never]
            ? never
            : U extends NonTraversableParent
              ? never
              : U extends object
                ? {
                    [K in keyof U & string]: string extends K
                      ? never
                      : (CanCarryHandle<U[K]> extends true ? readonly [K] : never)
                      | (HandlePathsOf<U[K], Rest> extends infer Sub extends readonly string[]
                        ? readonly [K, ...Sub]
                        : never);
                  }[keyof U & string]
                : never
        : never
      : never
    : never;

export type HandlePathMap<Space> = {
  readonly [K in keyof Space]?: readonly [HandlePathsOf<Space[K]>, ...HandlePathsOf<Space[K]>[]];
};

export interface FactSpaceOptions<Rq, Rs> {
  readonly handles?: {
    readonly request?: HandlePathMap<Rq>;
    readonly response?: HandlePathMap<Rs>;
  };
}

export interface HandlePathNode {
  leaf: boolean;
  readonly children: Map<string, HandlePathNode>;
}

export interface HandlePathSpec {
  readonly paths: ReadonlyMap<string, readonly (readonly string[])[]>;
  readonly trie: ReadonlyMap<string, HandlePathNode>;
}

export interface SpaceHandles {
  readonly request: HandlePathSpec;
  readonly response: HandlePathSpec;
}

const buildHandleSpec = (raw: ReadonlyMap<string, readonly (readonly string[])[]>): HandlePathSpec => {
  const paths = new Map<string, readonly (readonly string[])[]>();
  const trie = new Map<string, HandlePathNode>();
  for (const [key, list] of raw) {
    const dedup = new Map<string, readonly string[]>();
    const root: HandlePathNode = { leaf: false, children: new Map() };
    for (const segments of list) {
      const signature = JSON.stringify(segments);
      if (!dedup.has(signature)) dedup.set(signature, Object.freeze([...segments]));
      let node = root;
      for (const segment of segments) {
        let next = node.children.get(segment);
        if (!next) {
          next = { leaf: false, children: new Map() };
          node.children.set(segment, next);
        }
        node = next;
      }
      node.leaf = true;
    }
    paths.set(key, Object.freeze([...dedup.values()]));
    trie.set(key, root);
  }
  return Object.freeze({ paths, trie });
};

const EMPTY_SPEC: HandlePathSpec = buildHandleSpec(new Map());

export const EMPTY_HANDLES: SpaceHandles = Object.freeze({
  request: EMPTY_SPEC,
  response: EMPTY_SPEC,
});

const parseDirectionHandles = (value: unknown, where: string): Map<string, (readonly string[])[]> => {
  const parsed = new Map<string, (readonly string[])[]>();
  for (const [key, rawPaths] of plainRecordEntries(value, where, 'handle path map')) {
    if (!key) throw new TypeError(`${where} contains an empty fact key`);
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      throw new TypeError(`${where} key "${key}" must be a non-empty array of handle paths`);
    }
    const list: (readonly string[])[] = [];
    for (const segments of rawPaths) {
      if (!Array.isArray(segments) || segments.length === 0) {
        throw new TypeError(`${where} key "${key}" contains an empty handle path`);
      }
      for (const segment of segments) {
        if (typeof segment !== 'string' || !segment) {
          throw new TypeError(`${where} key "${key}" contains an invalid path segment`);
        }
      }
      list.push(segments as readonly string[]);
    }
    parsed.set(key, list);
  }
  return parsed;
};

const mergeDirection = (base: HandlePathSpec, extra: Map<string, (readonly string[])[]> | undefined): HandlePathSpec => {
  if (!extra || extra.size === 0) return base;
  const merged = new Map<string, (readonly string[])[]>();
  for (const [key, list] of base.paths) merged.set(key, [...list]);
  for (const [key, list] of extra) {
    const existing = merged.get(key);
    if (existing) existing.push(...list);
    else merged.set(key, [...list]);
  }
  return buildHandleSpec(merged);
};

export const parseSpaceHandles = (
  options: FactSpaceOptions<object, object> | undefined,
  base: SpaceHandles = EMPTY_HANDLES,
): SpaceHandles => {
  if (options === undefined) return base;
  const optionEntries = plainRecordEntries(options, 'defineFacts options', 'plain options object');
  let rawHandles: unknown = undefined;
  for (const [key, value] of optionEntries) {
    if (key !== 'handles') throw new TypeError(`defineFacts options has unknown key "${key}"`);
    rawHandles = value;
  }
  if (rawHandles === undefined) return base;
  let requestExtra: Map<string, (readonly string[])[]> | undefined;
  let responseExtra: Map<string, (readonly string[])[]> | undefined;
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
    request: mergeDirection(base.request, requestExtra),
    response: mergeDirection(base.response, responseExtra),
  });
};

const pushOwnChildren = (current: object, pending: object[]): void => {
  for (const key of Reflect.ownKeys(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (!descriptor) continue;
    if ('value' in descriptor) {
      if (isObject(descriptor.value)) pending.push(descriptor.value);
    } else if (descriptor.get) {
      const value: unknown = descriptor.get.call(current);
      if (isObject(value)) pending.push(value);
    }
  }
  if (current instanceof Map) {
    for (const [key, value] of current as Map<unknown, unknown>) {
      if (isObject(key)) pending.push(key);
      if (isObject(value)) pending.push(value);
    }
  } else if (current instanceof Set) {
    for (const value of current as Set<unknown>) {
      if (isObject(value)) pending.push(value);
    }
  }
};

const freezeHandleFreeSubtree = (root: object, where: string): void => {
  if (frozenHandleFree.has(root)) return;
  const visited = new Set<object>();
  const pending: object[] = [root];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (visited.has(current) || frozenHandleFree.has(current)) continue;
    if (resourceOf(current)) {
      throw new TypeError(`${where} contains an undeclared pipeline handle inside an opaque object`);
    }
    visited.add(current);
    if (isNonemptyTypedArray(current)) continue;
    pushOwnChildren(current, pending);
    Object.freeze(current);
  }
  for (const current of visited) frozenHandleFree.add(current);
};

// Returns true when the walked object or a descendant carries a declared handle
// or closes a cycle along the active prefix so callers never cache handle-bearing
// containers in `frozenHandleFree`.
const freezeAlongDeclaredPath = (
  current: object,
  node: HandlePathNode,
  where: string,
  active: Set<object>,
): boolean => {
  if (frozenHandleFree.has(current)) return false;
  if (active.has(current)) return true;
  if (resourceOf(current)) {
    if (node.leaf) return true;
    throw new TypeError(`${where} contains an undeclared pipeline handle inside an opaque object`);
  }
  if (isNonemptyTypedArray(current)) {
    frozenHandleFree.add(current);
    return false;
  }

  let hasHandleOrCycle = false;
  active.add(current);
  try {
    for (const key of Reflect.ownKeys(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor) continue;
      if ('value' in descriptor) {
        const child = descriptor.value;
        if (!isObject(child)) continue;
        const childNode = typeof key === 'string' ? node.children.get(key) : undefined;
        if (childNode) {
          if (freezeAlongDeclaredPath(child, childNode, where, active)) hasHandleOrCycle = true;
        } else {
          freezeHandleFreeSubtree(child, where);
        }
      } else if (descriptor.get) {
        // Production custody scanning only reads own data properties, so an
        // accessor property can never satisfy a declared handle path.
        const child: unknown = descriptor.get.call(current);
        if (isObject(child)) freezeHandleFreeSubtree(child, where);
      }
    }
    if (current instanceof Map) {
      for (const [key, value] of current as Map<unknown, unknown>) {
        if (isObject(key)) freezeHandleFreeSubtree(key, where);
        if (isObject(value)) freezeHandleFreeSubtree(value, where);
      }
    } else if (current instanceof Set) {
      for (const value of current as Set<unknown>) {
        if (isObject(value)) freezeHandleFreeSubtree(value, where);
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
  freezeHandleFreeSubtree(value, 'Pipeline value');
  return value;
};

const validateFacts = (facts: Facts, where: string): Facts => {
  assertPlainRecord(facts, where, 'plain fact dictionary');
  return facts;
};

export const freezeFacts = (facts: Facts, where: string, handlePaths: HandlePathSpec): Facts => {
  validateFacts(facts, where);
  if (!TEST_MODE) return facts;

  for (const key of Object.getOwnPropertyNames(facts)) {
    const value = Object.getOwnPropertyDescriptor(facts, key)!.value;
    if (!isObject(value)) continue;
    if (resourceOf(value)) continue;
    const node = handlePaths.trie.get(key);
    if (node) freezeAlongDeclaredPath(value, node, where, new Set());
    else freezeHandleFreeSubtree(value, where);
  }
  return Object.freeze(facts);
};
