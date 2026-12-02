import { parseJSONWithRawNumbers } from '@floway-dev/protocols/common';

const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();

export interface InboundRequestBody {
  bytes: Uint8Array;
  readonly streamError: string | null;
}

export const oneLineError = (error: unknown): string => {
  const msg = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim();
  return msg.length > 500 ? `${msg.slice(0, 497)}…` : msg;
};

export const toBodyBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);

// Reads the raw HTTP request body once so both the dump collector and the
// pipeline parse stage observe the exact wire bytes. Upload stream read errors
// are surfaced via `streamError` rather than thrown so dump capture still runs.
export const readInboundRequestBody = async (request: Request): Promise<InboundRequestBody> => {
  if (request.body === null) return { bytes: new Uint8Array(0), streamError: null };
  try {
    return { bytes: new Uint8Array(await request.arrayBuffer()), streamError: null };
  } catch (error) {
    return { bytes: new Uint8Array(0), streamError: oneLineError(error) };
  }
};

export type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string };

export const parseJsonBytes = (
  bytes: Uint8Array,
  options?: { readonly preserveRawNumbers?: boolean },
): JsonParseResult => {
  const text = utf8Decoder.decode(bytes);
  try {
    const value: unknown = options?.preserveRawNumbers
      ? parseJSONWithRawNumbers(text)
      : JSON.parse(text);
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
};

export const encodeUtf8 = (value: string): Uint8Array =>
  utf8Encoder.encode(value);
