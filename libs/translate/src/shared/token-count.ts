import { readSafeJsonInteger } from '@floway-dev/json-shared';

export const requireTokenCount = (name: string, value: unknown): number => {
  const parsed = readSafeJsonInteger(value);
  if (parsed === undefined || parsed < 0) throw new RangeError(`${name} must be a non-negative safe integer: ${String(value)}`);
  return parsed;
};
