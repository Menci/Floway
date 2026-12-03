import { isRawNumber } from '@floway-dev/protocols/common';

export const DEFAULT_MAX_COLLECTED_RESPONSE_BYTES = 64 * 1024 * 1024;

// Cheap iterative byte estimator for incremental collection bounds without
// hot-path per-event `JSON.stringify` serialization or call-stack recursion.
export const estimateJsonValueBytes = (value: unknown, budget: number): number => {
  if (!(budget > 0)) return 1;

  const stack: unknown[] = [value];
  let total = 0;

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined) {
      total += 4;
    } else {
      switch (typeof current) {
      case 'string':
        total += current.length + 2;
        break;
      case 'number':
        total += 16;
        break;
      case 'boolean':
        total += 5;
        break;
      case 'object': {
        if (isRawNumber(current)) {
          total += (current as { readonly rawJSON: string }).rawJSON.length;
        } else if (Array.isArray(current)) {
          total += 2 + current.length;
          if (total > budget) return total;
          for (let i = current.length - 1; i >= 0; i--) {
            stack.push(current[i]);
          }
        } else {
          total += 2;
          if (total > budget) return total;
          for (const key in current) {
            if (!Object.hasOwn(current, key)) continue;
            total += key.length + 4;
            if (total > budget) return total;
            stack.push((current as Record<string, unknown>)[key]);
          }
        }
        break;
      }
      default:
        total += 8;
        break;
      }
    }
    if (total > budget) return total;
  }

  return total;
};
