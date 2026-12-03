import { isRawNumber } from '@floway-dev/protocols/common';

export const DEFAULT_MAX_COLLECTED_RESPONSE_BYTES = 64 * 1024 * 1024;

// Cheap zero-allocation byte estimator for incremental collection bounds
// without hot-path per-event `JSON.stringify` serialization.
export const estimateJsonValueBytes = (value: unknown, budget: number): number => {
  if (budget <= 0) return 1;
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
  case 'string':
    return value.length + 2;
  case 'number':
    return 16;
  case 'boolean':
    return 5;
  case 'object': {
    if (isRawNumber(value)) return (value as { readonly rawJSON: string }).rawJSON.length;
    if (Array.isArray(value)) {
      let total = 2;
      for (const item of value) {
        total += estimateJsonValueBytes(item, budget - total) + 1;
        if (total > budget) return total;
      }
      return total;
    }
    let total = 2;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      total += key.length + 4 + estimateJsonValueBytes(entry, budget - total);
      if (total > budget) return total;
    }
    return total;
  }
  default:
    return 8;
  }
};
