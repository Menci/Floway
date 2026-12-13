import {
  decodeForgivingBase64,
  encodeBase64 as encodeProtocolBase64,
  encodeBase64url as encodeProtocolBase64url,
  normalizeForgivingBase64,
} from '@floway-dev/protocols/common';

export const decodeWebBase64 = (value: string): Uint8Array =>
  hasTypedArrayBase64()
    ? decodeForgivingBase64(value)
    : bytesFromBinaryString(atob(normalizeForgivingBase64(value)));

export const decodeWebBase64BinaryString = (value: string): string =>
  hasTypedArrayBase64()
    ? binaryStringFromBytes(decodeForgivingBase64(value))
    : atob(normalizeForgivingBase64(value));

export const encodeBase64BinaryString = (value: string): string =>
  hasTypedArrayBase64() ? encodeProtocolBase64(bytesFromBinaryString(value)) : btoa(value);

export const encodeBase64url = (bytes: Uint8Array): string =>
  hasTypedArrayBase64()
    ? encodeProtocolBase64url(bytes)
    : btoa(binaryStringFromBytes(bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

const hasTypedArrayBase64 = (): boolean =>
  typeof (Uint8Array as unknown as { fromBase64?: unknown }).fromBase64 === 'function'
  && typeof (Uint8Array.prototype as unknown as { toBase64?: unknown }).toBase64 === 'function';

const bytesFromBinaryString = (value: string): Uint8Array =>
  Uint8Array.from(value, character => character.charCodeAt(0));

const binaryStringFromBytes = (bytes: Uint8Array): string => {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return binary;
};
