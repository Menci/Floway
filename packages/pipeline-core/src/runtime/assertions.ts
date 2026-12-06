import { createDeepFreezer } from '../base/freeze.ts';
import { required } from '../spec.ts';
import type { NormalizedSpec } from '../spec.ts';
import { isStream } from '../stream.ts';

const freezeValueGraph = createDeepFreezer(isStream);

export const freezeValue = (value: unknown, allowedStreams?: ReadonlySet<object>): void => {
  freezeValueGraph(value, node => {
    if (!allowedStreams?.has(node)) throw new Error('Undeclared stream discovered inside value');
  });
};

export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

export const assertPlainObject: (value: unknown, context: string) => asserts value is Record<string, unknown> = (value, context) => {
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
