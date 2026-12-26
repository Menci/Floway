import { requireNonNegativeJsonInteger } from '@floway-dev/json-shared';

export const requireTokenCount = (name: string, value: unknown): number =>
  requireNonNegativeJsonInteger(value, name);
