import { parseBufferedHttpBody } from './body.ts';
import type { HttpResponseHead, HttpTransportFailure } from './types.ts';
import {
  err,
  getHeader,
  ok,
  type Result,
  type Scope,
  type Stream,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';

const concatByteChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
  if (totalBytes === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

export const readBufferedHttpResponseBody = async (
  scope: Pick<Scope, 'open'>,
  head: HttpResponseHead,
  body: Stream<Uint8Array, HttpTransportFailure> | null,
): Promise<Result<BufferedHttpBody, HttpTransportFailure>> => {
  if (body === null) {
    return ok({ kind: 'none' });
  }

  const reader = scope.open(body);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for await (const chunk of reader) {
      if (!chunk.ok) {
        return err(chunk.error);
      }
      if (chunk.value.byteLength > 0) {
        chunks.push(chunk.value);
        totalBytes += chunk.value.byteLength;
      }
    }
  } finally {
    reader.discard();
  }

  const contentType = getHeader(head.headers, 'content-type') ?? null;
  return ok(parseBufferedHttpBody(concatByteChunks(chunks, totalBytes), contentType));
};

// Reads a bounded UTF-8 prefix of an unexpected non-SSE body for contract error
// diagnostics without buffering unbounded payloads into memory.
export const readBoundedHttpResponseSnippet = async (
  scope: Pick<Scope, 'open'>,
  body: Stream<Uint8Array, HttpTransportFailure> | null,
  maxChars = 1024,
): Promise<Result<string, HttpTransportFailure>> => {
  if (body === null) {
    return ok('<empty>');
  }

  // Up to 4 UTF-8 bytes per Unicode scalar value plus 1 sentinel byte to detect
  // bodies that exceed the byte budget.
  const maxBytes = maxChars * 4 + 1;
  const reader = scope.open(body);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let exceededByteBudget = false;

  try {
    for await (const chunk of reader) {
      if (!chunk.ok) {
        return err(chunk.error);
      }
      const value = chunk.value;
      if (value.byteLength === 0) continue;

      const remaining = maxBytes - totalBytes;
      if (value.byteLength >= remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
        }
        exceededByteBudget = true;
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.discard();
  }

  if (totalBytes === 0) {
    return ok('<empty>');
  }

  const decoder = new TextDecoder();
  const text = decoder.decode(concatByteChunks(chunks, totalBytes), { stream: exceededByteBudget });
  if (text.length === 0) {
    return ok('<empty>');
  }
  if (text.length > maxChars || exceededByteBudget) {
    return ok(`${text.slice(0, maxChars)}...[truncated]`);
  }
  return ok(text);
};
