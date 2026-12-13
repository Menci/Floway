import {
  createPolyHasher,
  finalizePolyHashHex,
  type PolyHasher,
  type PolyHashKey,
} from '@floway-dev/poly-hash';
import {
  isLazyText,
  isRawNumber,
  writeJsonStringContent,
  type TextValue,
} from '@floway-dev/protocols/common';

const JSON_HASH_DOMAIN_PREFIX = 'floway:responses-json:v2\n';
const JSON_HASH_OUTPUT_PREFIX = 'v2:';

const isJsonOmittedValue = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol';

const writeJsonString = (value: TextValue, hasher: PolyHasher): void => {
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

const writeCanonicalJson = (value: unknown, hasher: PolyHasher): void => {
  if (typeof value === 'string' || isLazyText(value)) {
    writeJsonString(value, hasher);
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
        writeCanonicalJson(entry, hasher);
      }
    }
    hasher.updateUtf8String(']');
    return;
  }

  const record = value as Readonly<Record<string, unknown>>;
  const keys = Object.keys(record);
  if (keys.length > 1) keys.sort();
  hasher.updateUtf8String('{');
  let first = true;
  for (const key of keys) {
    const entry = record[key];
    if (isJsonOmittedValue(entry)) continue;
    if (!first) hasher.updateUtf8String(',');
    first = false;
    writeJsonString(key, hasher);
    hasher.updateUtf8String(':');
    writeCanonicalJson(entry, hasher);
  }
  hasher.updateUtf8String('}');
};

export const hashOpenAIResponsesJson = (
  value: unknown,
  polyHashKey: PolyHashKey,
): string => {
  const hasher = createPolyHasher(polyHashKey);
  hasher.updateUtf8String(JSON_HASH_DOMAIN_PREFIX);
  writeCanonicalJson(value, hasher);
  return `${JSON_HASH_OUTPUT_PREFIX}${finalizePolyHashHex(polyHashKey, hasher.digest())}`;
};
