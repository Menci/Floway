import { createDeepFreezer } from './freeze.ts';
import { getCarriedResources, isResource } from '../resource.ts';
import { required } from '../spec.ts';
import type { NormalizedSpec } from '../spec.ts';

const freezeValueGraph = createDeepFreezer(isResource);

export const freezeValue = (value: unknown): void => {
  freezeValueGraph(value, () => {
    throw new Error('Undeclared resource discovered inside value');
  });
};

// Assertions-mode (`assertions: true`) contract verification: deep-freezes
// outbound data and bidirectionally validates `carryResources` (catching both
// undeclared nested handles and stale declarations), keeping production runs
// at O(keys) direct reference handoff.
export const freezeAndVerifyOutbound = (values: Record<string, unknown>): void => {
  for (const key of Object.keys(values)) {
    const value = values[key];
    if (typeof value !== 'object' || value === null || isResource(value)) continue;

    const carried = getCarriedResources(value);
    const allowed = carried !== undefined ? new Set<object>(carried) : null;
    const found = new Set<object>();

    freezeValueGraph(value, node => {
      if (!allowed?.has(node)) {
        throw new Error(`Undeclared resource discovered inside value at key "${key}"`);
      }
      found.add(node);
    });

    if (allowed !== null) {
      for (const handle of allowed) {
        if (!found.has(handle)) {
          throw new Error(`Carried resource not found inside value at key "${key}"`);
        }
      }
    }
  }
  Object.freeze(values);
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const assertPlainObject: (value: unknown, context: string) => asserts value is Record<string, unknown> = (value, context) => {
  if (!isPlainObject(value)) throw new Error(`Expected plain object at ${context}`);
};

export const assertExactSpec = (value: unknown, spec: NormalizedSpec, context: string): void => {
  assertPlainObject(value, context);
  for (const [key, presence] of spec) {
    if (presence === required && !Object.hasOwn(value, key)) {
      throw new Error(`Missing required key "${key}" at ${context}`);
    }
  }
  for (const key of Object.keys(value)) {
    if (!spec.has(key)) throw new Error(`Undeclared key "${key}" at ${context}`);
  }
};

export const assertHandoff = (
  outObj: unknown,
  inObj: Record<string, unknown>,
  provides: NormalizedSpec,
  consumes: readonly string[],
  context: string,
): void => {
  assertPlainObject(outObj, context);
  const consumeSet = new Set(consumes);

  for (const key of consumeSet) {
    if (!provides.has(key) && Object.hasOwn(outObj, key)) {
      throw new Error(`Consumed key "${key}" must be absent after handoff at ${context}`);
    }
  }
  for (const [key, presence] of provides) {
    if (presence === required && !Object.hasOwn(outObj, key)) {
      throw new Error(`Required provided key "${key}" missing at ${context}`);
    }
  }
  for (const key of Object.keys(inObj)) {
    if (!consumeSet.has(key)) {
      if (!Object.hasOwn(outObj, key)) {
        throw new Error(`Non-consumed key "${key}" was dropped across handoff at ${context}`);
      }
      if (!provides.has(key) && !Object.is(outObj[key], inObj[key])) {
        throw new Error(`Open-set key "${key}" was not preserved across handoff at ${context}`);
      }
    }
  }
  for (const key of Object.keys(outObj)) {
    if (!provides.has(key) && (!Object.hasOwn(inObj, key) || consumeSet.has(key))) {
      throw new Error(`Undeclared key "${key}" introduced during handoff at ${context}`);
    }
  }
};
