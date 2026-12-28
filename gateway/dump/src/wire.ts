import { readChunks } from './stream.ts';
import {
  isSensitiveHeader,
  REDACTED_HEADER_VALUE,
  type DumpBody,
} from '@floway-dev/gateway-contracts';
import { encodeBase64 } from '@floway-dev/json-shared';
import { isTextualMediaType } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();

// A multiple of 3, so every slice but the last encodes to unpadded base64 that
// concatenates into the base64 of the whole body.
const SLICE_BYTES = 48 * 1024;

export const contentTypeOf = (headers: ReadonlyArray<readonly [string, string]>): string =>
  headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '';

// The owner of a key may read the dump, but the upstream credentials in it
// belong to an operator who granted Model.Use, not to that key owner.
export const redactSensitiveHeaders = (headers: ReadonlyArray<readonly [string, string]>): Array<[string, string]> =>
  headers.map(([name, value]) => [name, isSensitiveHeader(name) ? REDACTED_HEADER_VALUE : value]);

type BodySource = () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>;

export async function* openBodyChunks(open: BodySource, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  if (signal?.aborted) return;
  const stream = await open();
  if (signal?.aborted) {
    await stream.cancel().catch(() => {});
    return;
  }
  yield* readChunks(stream, signal);
}

// Wire encoding decision: textual content-types try UTF-8 first and fall
// back to base64 when the bytes do not decode cleanly (a content-type
// that lied about being text). The body is only inspected, never retained.
export const chooseBodyEncoding = async (
  open: BodySource,
  contentType: string,
  signal?: AbortSignal,
): Promise<DumpBody['encoding']> => {
  if (!isTextualMediaType(contentType)) return 'base64';
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for await (const chunk of openBodyChunks(open, signal)) {
    try {
      decoder.decode(chunk, { stream: true });
    } catch {
      return 'base64';
    }
  }
  if (signal?.aborted) return 'base64';
  try {
    decoder.decode();
    return 'utf8';
  } catch {
    return 'base64';
  }
};

async function* encodeUtf8Data(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for await (const chunk of chunks) {
    for (let offset = 0; offset < chunk.byteLength; offset += SLICE_BYTES) {
      const text = decoder.decode(chunk.subarray(offset, offset + SLICE_BYTES), { stream: true });
      yield textEncoder.encode(JSON.stringify(text).slice(1, -1));
    }
  }
  decoder.decode();
}

async function* encodeBase64Data(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let carry = new Uint8Array(0);
  for await (const chunk of chunks) {
    let bytes = chunk;
    if (carry.byteLength > 0) {
      const joined = new Uint8Array(carry.byteLength + bytes.byteLength);
      joined.set(carry, 0);
      joined.set(bytes, carry.byteLength);
      bytes = joined;
    }
    const aligned = bytes.byteLength - (bytes.byteLength % 3);
    for (let offset = 0; offset < aligned; offset += SLICE_BYTES) {
      yield textEncoder.encode(encodeBase64(bytes.subarray(offset, Math.min(offset + SLICE_BYTES, aligned))));
    }
    carry = bytes.slice(aligned);
  }
  if (carry.byteLength > 0) yield textEncoder.encode(encodeBase64(carry));
}

// Streams the JSON text of a `DumpBody` whose bytes arrive in `chunks`.
export async function* renderBody(
  encoding: DumpBody['encoding'],
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  yield textEncoder.encode(`{"encoding":"${encoding}","data":"`);
  yield* encoding === 'utf8' ? encodeUtf8Data(chunks) : encodeBase64Data(chunks);
  yield textEncoder.encode('"}');
}

// Streams the JSON text of a `DumpBody` for a body that can be opened twice:
// once to pick the encoding and once to render it. Opening the second handle
// inside `openBodyChunks` defers acquisition past `renderBody`'s opening prefix
// yield so cancelling during `chooseBodyEncoding` never leaves an unstepped
// stream holding an open file handle.
export async function* renderOpenBody(
  open: BodySource,
  contentType: string,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const encoding = await chooseBodyEncoding(open, contentType, signal);
  if (signal?.aborted) return;
  yield* renderBody(encoding, openBodyChunks(open, signal));
}
