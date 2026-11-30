import {
  appendOpaqueTrailer,
  decodeOpaqueValue,
  encodeOpaqueValue,
  isJsonObject,
  MAX_OPAQUE_TRAILER_BYTES,
  splitOpaqueTrailer,
  type OpaqueValueOrigin,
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

const parseData = (value: unknown): CopilotItemIdData | null => {
  if (!isJsonObject(value)) return null;
  if (
    Object.keys(value).length !== 3
    || value.version !== 1
    || (value.origin !== 'raw' && value.origin !== 'base64' && value.origin !== 'base64url')
    || typeof value.id !== 'string'
    || value.id.length === 0
  ) return null;
  return { version: 1, origin: value.origin, id: value.id };
};

export const wrapCopilotItemId = (value: string, id: string): string => {
  if (id.length === 0) throw new TypeError('Cannot carry an empty Copilot item id');
  const original = decodeOpaqueValue(value);
  const metadata = textEncoder.encode(JSON.stringify({
    version: 1,
    origin: original.origin,
    id,
  } satisfies CopilotItemIdData));
  if (metadata.length > MAX_OPAQUE_TRAILER_BYTES) throw new RangeError('Copilot item id metadata exceeds the 2-byte length marker');
  return appendOpaqueTrailer(original, metadata);
};

export const unwrapCopilotItemId = (value: string): DecodedCopilotItemIdCarrier => {
  const framed = splitOpaqueTrailer(value);
  if (framed === null) return { kind: 'foreign', value };

  try {
    const parsed: unknown = JSON.parse(fatalTextDecoder.decode(framed.trailer));
    const data = parseData(parsed);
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
