import { required } from './spec.ts';
import type { NormalizedSpec } from './spec.ts';

const frozenHandleFree = new WeakSet<object>();

export const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

export const assertPlainRecord: (value: unknown, context: string) => asserts value is Record<string, unknown> = (value, context) => {
  if (!isPlainRecord(value)) throw new Error(`Expected plain fact record at ${context}`);
};

export const assertExactSpec = (facts: unknown, spec: NormalizedSpec, context: string): void => {
  assertPlainRecord(facts, context);
  for (const [key, presence] of spec) {
    if (presence === required && !Object.hasOwn(facts, key)) {
      throw new Error(`Missing required key "${key}" at ${context}`);
    }
  }
  for (const key of Object.keys(facts)) {
    if (!spec.has(key)) throw new Error(`Undeclared key "${key}" at ${context}`);
  }
};

export const assertHandoff = (
  outFacts: unknown,
  inFacts: Record<string, unknown>,
  provides: NormalizedSpec,
  consumes: readonly string[],
  context: string,
): void => {
  assertPlainRecord(outFacts, context);
  const consumeSet = new Set(consumes);

  for (const key of consumeSet) {
    if (!provides.has(key) && Object.hasOwn(outFacts, key)) {
      throw new Error(`Consumed key "${key}" must be absent after handoff at ${context}`);
    }
  }
  for (const [key, presence] of provides) {
    if (presence === required && !Object.hasOwn(outFacts, key)) {
      throw new Error(`Required provided key "${key}" missing at ${context}`);
    }
  }
  for (const key of Object.keys(inFacts)) {
    if (!consumeSet.has(key)) {
      if (!Object.hasOwn(outFacts, key)) {
        throw new Error(`Non-consumed key "${key}" was dropped across handoff at ${context}`);
      }
      if (!provides.has(key) && !Object.is(outFacts[key], inFacts[key])) {
        throw new Error(`Open-set key "${key}" was not preserved across handoff at ${context}`);
      }
    }
  }
  for (const key of Object.keys(outFacts)) {
    if (!provides.has(key) && (!Object.hasOwn(inFacts, key) || consumeSet.has(key))) {
      throw new Error(`Undeclared key "${key}" introduced during handoff at ${context}`);
    }
  }
};

const CLEAN = 0;
const HAS_HANDLE = 1;
const HAS_CYCLE = 2;
const HAS_MUTABLE_COLLECTION = 4;

interface FreezeFrame {
  readonly node: object;
  readonly children: unknown[];
  readonly freezeSelf: boolean;
  index: number;
  flags: number;
}

const isObj = (v: unknown): v is object => v !== null && typeof v === 'object';

export const deepFreeze = (
  value: unknown,
  isLinearHandle: (node: object) => boolean,
  allowedHandles?: ReadonlySet<object>,
): void => {
  const active = new Set<object>();
  const visited = new Map<object, number>();

  const finishLeaf = (node: object, flags: number, freezeSelf: boolean): number => {
    if (freezeSelf && !Object.isFrozen(node)) Object.freeze(node);
    visited.set(node, flags);
    if (flags === CLEAN) frozenHandleFree.add(node);
    return flags;
  };

  const enter = (node: unknown): number | FreezeFrame => {
    if (!isObj(node)) return CLEAN;
    if (isLinearHandle(node)) {
      if (!allowedHandles?.has(node)) throw new Error('Undeclared handle discovered inside fact value');
      return HAS_HANDLE;
    }
    if (frozenHandleFree.has(node)) return CLEAN;
    if (active.has(node)) return HAS_CYCLE;
    const previous = visited.get(node);
    if (previous !== undefined) return previous;

    if (ArrayBuffer.isView(node)) {
      // Nonempty typed arrays throw TypeError on Object.freeze and hold only scalar elements.
      return finishLeaf(node, CLEAN, node.byteLength === 0);
    }

    let flags = CLEAN;
    const children: unknown[] = [];

    // Object.freeze does not block Map.prototype.set or Set.prototype.add, so
    // never cache collections or any ancestor containing them in frozenHandleFree.
    if (node instanceof Map) {
      flags |= HAS_MUTABLE_COLLECTION;
      for (const [k, v] of node.entries()) {
        if (isObj(k)) children.push(k);
        if (isObj(v)) children.push(v);
      }
    } else if (node instanceof Set) {
      flags |= HAS_MUTABLE_COLLECTION;
      for (const v of node.values()) {
        if (isObj(v)) children.push(v);
      }
    }

    for (const key of Reflect.ownKeys(node)) {
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (descriptor === undefined) continue;
      if ('value' in descriptor) {
        if (isObj(descriptor.value)) children.push(descriptor.value);
      } else {
        flags |= HAS_MUTABLE_COLLECTION;
      }
    }

    if (children.length === 0) return finishLeaf(node, flags, true);
    active.add(node);
    return { node, children, freezeSelf: true, index: 0, flags };
  };

  const root = enter(value);
  if (typeof root === 'number') return;

  const stack: FreezeFrame[] = [root];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.index < frame.children.length) {
      const next = enter(frame.children[frame.index++]!);
      if (typeof next === 'number') frame.flags |= next;
      else stack.push(next);
      continue;
    }
    active.delete(frame.node);
    finishLeaf(frame.node, frame.flags, frame.freezeSelf);
    stack.pop();
    if (stack.length > 0) stack[stack.length - 1]!.flags |= frame.flags;
  }
};
