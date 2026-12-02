import { isRawNumber } from '@floway-dev/protocols/common';

// Recursively clone JSON-shaped values while preserving `JSON.rawJSON` leaves
// verbatim so their intrinsic raw-JSON identity survives cloning intact.
export const cloneJsonValue = <T>(value: T): T => {
  if (value === null || typeof value !== 'object' || isRawNumber(value)) return value;
  if (Array.isArray(value)) return value.map(cloneJsonValue) as unknown as T;
  const cloned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const next = cloneJsonValue(entry);
    if (key === '__proto__') {
      Object.defineProperty(cloned, key, {
        value: next,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      cloned[key] = next;
    }
  }
  return cloned as T;
};
