import { encodeHex } from '@floway-dev/json-shared';

export const generateSessionToken = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return encodeHex(bytes);
};
