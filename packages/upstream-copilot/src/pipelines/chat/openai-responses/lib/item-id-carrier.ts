import {
  appendOpaqueTrailer,
  concatBytes,
  decodeCanonicalBase64,
  decodeCanonicalBase64url,
  decodeOpaqueValue,
  encodeBase64,
  encodeBase64url,
  encodeOpaqueValue,
  MAX_OPAQUE_TRAILER_BYTES,
  type OpaqueValueOrigin,
  type SplitOpaqueTrailer,
} from '@floway-dev/protocols/common';

interface CopilotItemIdData {
  version: 1;
  origin: OpaqueValueOrigin;
  id: string;
}

export type DecodedCopilotItemIdCarrier =
  | { kind: 'foreign'; value: string }
  | ({ kind: 'owned'; value: string } & CopilotItemIdData);

const textEncoder = new TextEncoder();
const fatalTextDecoder = new TextDecoder('utf-8', { fatal: true });

// Standard opaque trailers carry a 2-byte big-endian length (>= 1).
// Extended trailer framing for metadata exceeding 65535 bytes appends:
//   [originalBytes, trailerBytes, uint32be(trailerLength), 0x00, 0x00]
// so the trailing 0x00 0x00 sentinel never collides with a standard trailer.
const STANDARD_MARKER_BYTES = 2;
const EXTENDED_MARKER_BYTES = 6;
const MAX_EXTENDED_TRAILER_BYTES = 0xffff_ffff;

const uint32be = (length: number): Uint8Array => new Uint8Array([
  (length >>> 24) & 0xff,
  (length >>> 16) & 0xff,
  (length >>> 8) & 0xff,
  length & 0xff,
]);

const appendExtendedOpaqueTrailer = (
  original: { readonly bytes: Uint8Array; readonly origin: OpaqueValueOrigin },
  trailer: Uint8Array,
): string => {
  if (trailer.length > MAX_EXTENDED_TRAILER_BYTES) {
    throw new RangeError('Copilot item id metadata exceeds the 4-byte length marker');
  }
  const framed = concatBytes(
    original.bytes,
    trailer,
    uint32be(trailer.length),
    new Uint8Array([0, 0]),
  );
  return original.origin === 'base64url' ? encodeBase64url(framed) : encodeBase64(framed);
};

// Decode canonical base64 / base64url once, then inspect the trailing length
// marker for either a standard 2-byte trailer or an extended 6-byte trailer.
const splitCopilotOpaqueTrailer = (value: string): SplitOpaqueTrailer | null => {
  const framed = decodeCanonicalBase64(value) ?? decodeCanonicalBase64url(value);
  if (framed === null || framed.length < STANDARD_MARKER_BYTES + 1) return null;

  const standardLength = (framed[framed.length - 2]! << 8) | framed[framed.length - 1]!;
  if (standardLength >= 1) {
    const originalLength = framed.length - STANDARD_MARKER_BYTES - standardLength;
    if (originalLength < 0) return null;
    return {
      original: framed.subarray(0, originalLength),
      trailer: framed.subarray(originalLength, framed.length - STANDARD_MARKER_BYTES),
    };
  }

  if (framed.length < EXTENDED_MARKER_BYTES + 1) return null;
  const lengthOffset = framed.length - EXTENDED_MARKER_BYTES;
  const extendedLength = (
    ((framed[lengthOffset]! << 24) >>> 0)
    + ((framed[lengthOffset + 1]! << 16) >>> 0)
    + (framed[lengthOffset + 2]! << 8)
    + framed[lengthOffset + 3]!
  );
  const originalLength = lengthOffset - extendedLength;
  if (extendedLength <= MAX_OPAQUE_TRAILER_BYTES || originalLength < 0) return null;

  return {
    original: framed.subarray(0, originalLength),
    trailer: framed.subarray(originalLength, lengthOffset),
  };
};

const parseData = (value: unknown): CopilotItemIdData | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== 3
    || record.version !== 1
    || (record.origin !== 'raw' && record.origin !== 'base64' && record.origin !== 'base64url')
    || typeof record.id !== 'string'
    || record.id.length === 0
  ) return null;
  return { version: 1, origin: record.origin, id: record.id };
};

export const wrapCopilotItemId = (value: string, id: string): string => {
  if (id.length === 0) throw new TypeError('Cannot carry an empty Copilot item id');
  const original = decodeOpaqueValue(value);
  const metadata = textEncoder.encode(JSON.stringify({
    version: 1,
    origin: original.origin,
    id,
  } satisfies CopilotItemIdData));
  if (metadata.length > MAX_OPAQUE_TRAILER_BYTES) {
    return appendExtendedOpaqueTrailer(original, metadata);
  }
  return appendOpaqueTrailer(original, metadata);
};

export const unwrapCopilotItemId = (value: string): DecodedCopilotItemIdCarrier => {
  const framed = splitCopilotOpaqueTrailer(value);
  if (framed === null) return { kind: 'foreign', value };

  try {
    const data = parseData(JSON.parse(fatalTextDecoder.decode(framed.trailer)) as unknown);
    if (data === null) return { kind: 'foreign', value };
    return {
      kind: 'owned',
      value: encodeOpaqueValue(framed.original, data.origin),
      ...data,
    };
  } catch {
    return { kind: 'foreign', value };
  }
};
