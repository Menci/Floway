import { isRawNumber } from './json.ts';
import {
  isLazyText,
  writeJsonStringContent,
  type TextValue,
} from './lazy-text.ts';
import type { PolyHasher } from '@floway-dev/poly-hash';

export const isJsonOmittedValue = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol';

export const writePolyHashJsonString = (value: TextValue, hasher: PolyHasher): void => {
  hasher.updateUtf8String('"');
  if (typeof value === 'string') {
    writeJsonStringContent(value, chunk => {
      hasher.updateUtf8String(chunk);
    });
  } else {
    for (const chunk of value.chunks) {
      if (chunk.kind === 'inline') {
        writeJsonStringContent(chunk.text, part => {
          hasher.updateUtf8String(part);
        });
      } else {
        hasher.updateDigest(chunk.blob.jsonEscapedPolyHash);
      }
    }
  }
  hasher.updateUtf8String('"');
};

export const writeCanonicalObjectToPolyHasher = (
  obj: Readonly<Record<string, unknown>>,
  hasher: PolyHasher,
  keepKey?: (key: string, value: unknown) => boolean,
  writeValue?: (key: string, value: unknown, hasher: PolyHasher) => void,
): void => {
  const keys = Object.keys(obj);
  if (keys.length > 1) keys.sort();
  hasher.updateUtf8String('{');
  let first = true;
  for (const key of keys) {
    const entry = obj[key];
    if (isJsonOmittedValue(entry)) continue;
    if (keepKey !== undefined && !keepKey(key, entry)) continue;
    if (!first) hasher.updateUtf8String(',');
    first = false;
    writePolyHashJsonString(key, hasher);
    hasher.updateUtf8String(':');
    if (writeValue !== undefined) {
      writeValue(key, entry, hasher);
    } else {
      writeCanonicalJsonToPolyHasher(entry, hasher);
    }
  }
  hasher.updateUtf8String('}');
};

// Streams deterministic key-sorted JSON directly from immutable JS values
// (including O(1) `LazyText` blob digests) without allocating cloned objects,
// mutating keys, or creating generator frames.
export const writeCanonicalJsonToPolyHasher = (value: unknown, hasher: PolyHasher): void => {
  if (typeof value === 'string' || isLazyText(value)) {
    writePolyHashJsonString(value, hasher);
    return;
  }
  if (typeof value === 'number') {
    hasher.updateUtf8String(Number.isFinite(value) ? String(value) : 'null');
    return;
  }
  if (isRawNumber(value)) {
    hasher.updateUtf8String((value as { readonly rawJSON: string }).rawJSON);
    return;
  }
  if (typeof value === 'boolean') {
    hasher.updateUtf8String(value ? 'true' : 'false');
    return;
  }
  if (value === null || typeof value !== 'object') {
    hasher.updateUtf8String('null');
    return;
  }
  if (Array.isArray(value)) {
    hasher.updateUtf8String('[');
    for (let index = 0; index < value.length; index++) {
      if (index > 0) hasher.updateUtf8String(',');
      const entry = value[index];
      if (isJsonOmittedValue(entry)) {
        hasher.updateUtf8String('null');
      } else {
        writeCanonicalJsonToPolyHasher(entry, hasher);
      }
    }
    hasher.updateUtf8String(']');
    return;
  }
  writeCanonicalObjectToPolyHasher(value as Readonly<Record<string, unknown>>, hasher);
};
