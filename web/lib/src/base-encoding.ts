import {
  decodeForgivingBase64,
  encodeBase64 as encodeProtocolBase64,
  encodeBase64url as encodeProtocolBase64url,
} from '@floway-dev/protocols/common';

const ASCII_WHITESPACE = /[\t\n\f\r ]/g;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_BODY = /^[A-Za-z0-9+/]*$/;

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

const normalizeForgivingBase64 = (value: string): string => {
  // https://infra.spec.whatwg.org/#forgiving-base64-decode
  let normalized = value.replace(ASCII_WHITESPACE, '');
  if (normalized.length % 4 === 0) {
    normalized = normalized.endsWith('==')
      ? normalized.slice(0, -2)
      : normalized.endsWith('=') ? normalized.slice(0, -1) : normalized;
  }
  const remainder = normalized.length % 4;
  if (remainder === 1) throw new Error('Invalid base64 length');
  if (!BASE64_BODY.test(normalized)) throw new Error('Invalid base64 character');
  if (remainder === 2 || remainder === 3) {
    const index = BASE64_ALPHABET.indexOf(normalized.at(-1)!);
    const canonical = BASE64_ALPHABET[index & (remainder === 2 ? 0x30 : 0x3c)]!;
    normalized = `${normalized.slice(0, -1)}${canonical}`;
  }
  return normalized.padEnd(normalized.length + (4 - remainder) % 4, '=');
};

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
