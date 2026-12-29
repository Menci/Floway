import { hex } from '@scure/base';

// Copy into a fresh ArrayBuffer-backed Uint8Array because `bytes: Uint8Array`
// defaults to `Uint8Array<ArrayBufferLike>`: TypeScript's `BufferSource`
// requires `ArrayBuffer` (excluding `SharedArrayBuffer`), and Web Crypto
// rejects `SharedArrayBuffer`-backed views at runtime.
export const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return hex.encode(new Uint8Array(digest));
};
