import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { jsonByteChunks } from '@floway-dev/protocols/common';

const sha256JsonHex = (value: unknown): string => {
  const hash = sha256.create();
  for (const chunk of jsonByteChunks(value)) hash.update(chunk);
  return bytesToHex(hash.digest());
};

export const hashOpenAIResponsesJson = async (value: unknown): Promise<string> =>
  sha256JsonHex(sortJson(value));

const sortJson = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => [key, sortJson(entry)]),
  );
};
