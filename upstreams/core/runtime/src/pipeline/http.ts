import {
  DEFAULT_BODY_SNIPPET_MAX_CHARS,
  EMPTY_BODY_SNIPPET,
  formatBodyTextSnippet,
  parseBufferedHttpBody,
} from '../http/body.ts';
import type { HttpResponseHead, HttpTransportFailure } from '../http/types.ts';
import {
  err,
  getHeader,
  ok,
  type Result,
  type Scope,
  type Stream,
} from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';

export interface OutboundHttpResponse {
  readonly head: HttpResponseHead;
  readonly body: Stream<Uint8Array, HttpTransportFailure> | null;
}

const utf8Decoder = new TextDecoder();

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

export const readBoundedHttpResponseSnippet = async (
  scope: Pick<Scope, 'open'>,
  body: Stream<Uint8Array, HttpTransportFailure> | null,
  maxChars = DEFAULT_BODY_SNIPPET_MAX_CHARS,
): Promise<Result<string, HttpTransportFailure>> => {
  if (body === null) {
    return ok(EMPTY_BODY_SNIPPET);
  }

  // 3-byte UTF-8 BOM + at most 3 UTF-8 bytes per UTF-16 code unit + 1 sentinel byte.
  const maxBytes = maxChars * 3 + 4;
  const reader = scope.open(body);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for await (const chunk of reader) {
      if (!chunk.ok) {
        return err(chunk.error);
      }
      const value = chunk.value;
      if (value.byteLength === 0) continue;

      const remaining = maxBytes - totalBytes;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes = maxBytes;
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.discard();
  }

  if (totalBytes === 0) {
    return ok(EMPTY_BODY_SNIPPET);
  }

  return ok(formatBodyTextSnippet(utf8Decoder.decode(concatByteChunks(chunks, totalBytes)), maxChars));
};
