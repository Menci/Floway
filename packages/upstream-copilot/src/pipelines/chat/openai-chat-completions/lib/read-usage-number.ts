import { isRawNumber, parseJsonNumber, type JsonNumber } from '@floway-dev/protocols/common';

export const readUsageNumber = (value: unknown): JsonNumber | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (!isRawNumber(value)) return undefined;
  try {
    return parseJsonNumber(value, 'usage');
  } catch {
    return undefined;
  }
};
