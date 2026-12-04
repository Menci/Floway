import { createDeepFreezer } from '../base/freeze.ts';
import { isManagedStream } from '../handles/stream.ts';
import { required } from '../spec.ts';
import type { NormalizedSpec } from '../spec.ts';

const freezeFactGraph = createDeepFreezer(isManagedStream);

export const freezeFactValue = (value: unknown, allowedHandles?: ReadonlySet<object>): void => {
  freezeFactGraph(value, node => {
    if (!allowedHandles?.has(node)) throw new Error('Undeclared handle discovered inside fact value');
  });
};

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
