import { isRawNumber } from '@floway-dev/protocols/common';

// Recursively clone JSON-shaped values while preserving `JSON.rawJSON` leaves
// verbatim and retaining custom `ownKeys` enumeration order (such as Gemini
// `propertyOrdering` proxies with integer-named keys).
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
  const sourceKeys = Object.keys(value);
  const clonedKeys = Object.keys(cloned);
  if (sourceKeys.some((key, index) => key !== clonedKeys[index])) {
    return new Proxy(cloned, {
      ownKeys: target => [
        ...sourceKeys.filter(key => Object.hasOwn(target, key)),
        ...Reflect.ownKeys(target).filter(key => typeof key !== 'string' || !sourceKeys.includes(key)),
      ],
    }) as T;
  }
  return cloned as T;
};
