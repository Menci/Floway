import {
  createPolyHasher,
  finalizePolyHashHex,
  type PolyHashKey,
} from '@floway-dev/poly-hash';
import { writeCanonicalJsonToPolyHasher } from '@floway-dev/protocols/common';

const JSON_HASH_DOMAIN_PREFIX = 'floway:responses-json:v2\n';
const JSON_HASH_OUTPUT_PREFIX = 'v2:';

export const hashOpenAIResponsesJson = (
  value: unknown,
  polyHashKey: PolyHashKey,
): string => {
  const hasher = createPolyHasher(polyHashKey);
  hasher.updateUtf8String(JSON_HASH_DOMAIN_PREFIX);
  writeCanonicalJsonToPolyHasher(value, hasher);
  return `${JSON_HASH_OUTPUT_PREFIX}${finalizePolyHashHex(polyHashKey, hasher.digest())}`;
};
