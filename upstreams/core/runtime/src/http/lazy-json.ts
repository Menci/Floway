import { sha256 } from '@noble/hashes/sha2.js';

import { HttpBodySourceError, type ReplayableBody } from '@floway-dev/http';
import {
  encodeBase64,
  encodeHex,
  isLazyText,
  isRawNumber,
  type ExternalBlobRef,
  type LazyText,
  type LazyTextBlobStore,
} from '@floway-dev/protocols/common';

const LAZY_JSON_PREFETCH_WINDOW = 4;

const JSON_STRING_ESCAPE_CHUNK_CHARS = 32 * 1024;
// Strings without quotes, backslashes, ASCII control chars, or UTF-16 surrogates
// need no JSON escaping and can be framed directly without copying multi-MB values.
const NEEDS_JSON_ESCAPE_PATTERN = /[\\"\u0000-\u001f\ud800-\udfff]/;
const LITERAL_FLUSH_CHARS = 16 * 1024;
const LARGE_INLINE_STRING_THRESHOLD_CHARS = 32 * 1024;
const UTF8_ENCODE_SLICE_CHARS = 32 * 1024;
// 48 KiB is an exact multiple of 3 (16,384 triplets -> 64 KiB Base64 ASCII),
// keeping every Base64 block padding-free and bounded even for multi-MB chunks.
const BASE64_ENCODE_BLOCK_BYTES = 48 * 1024;

const textEncoder = new TextEncoder();

type JsonPlanSegment =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'inline-string-content'; readonly text: string }
  | { readonly kind: 'blob'; readonly blob: ExternalBlobRef };

interface LazyJsonPlan {
  readonly segments: readonly JsonPlanSegment[];
  readonly blobRefs: readonly ExternalBlobRef[];
  readonly contentLength: number;
}

const utf8ByteLength = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      code >= 0xd800
      && code <= 0xdbff
      && i + 1 < text.length
      && text.charCodeAt(i + 1) >= 0xdc00
      && text.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

const sliceEndOutsideSurrogatePair = (text: string, offset: number, maxChars: number): number => {
  let end = Math.min(text.length, offset + maxChars);
  if (end < text.length) {
    const lastCode = text.charCodeAt(end - 1);
    const nextCode = text.charCodeAt(end);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end += 1;
    }
  }
  return end;
};

// Streams JSON-escaped string content (excluding surrounding quotes) in fixed
// slices while keeping UTF-16 surrogate pairs intact across slice boundaries.
export const writeJsonStringContent = (
  value: string,
  write: (chunk: string) => void,
): void => {
  if (value.length === 0) return;
  if (!NEEDS_JSON_ESCAPE_PATTERN.test(value)) {
    write(value);
    return;
  }
  if (value.length < JSON_STRING_ESCAPE_CHUNK_CHARS) {
    write(JSON.stringify(value).slice(1, -1));
    return;
  }
  for (let offset = 0; offset < value.length;) {
    const end = sliceEndOutsideSurrogatePair(value, offset, JSON_STRING_ESCAPE_CHUNK_CHARS);
    const escaped = JSON.stringify(value.slice(offset, end));
    write(escaped.slice(1, -1));
    offset = end;
  }
};

// Mirrors `@discoveryjs/json-ext`'s `replaceValue` (used by `jsonByteChunks`)
// so `toJSON`, omitted functions/symbols, and boxed primitives match byte-for-byte.
const replaceJsonValue = (raw: unknown): unknown => {
  let value = raw;
  if (
    value !== null
    && value !== undefined
    && !isLazyText(value)
    && !isRawNumber(value)
    && typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    value = (value as { toJSON: () => unknown }).toJSON();
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (typeof value === 'object' && value !== null && !isLazyText(value) && !isRawNumber(value)) {
    const ctor = (value as { constructor?: unknown }).constructor;
    if (ctor === String || ctor === Number || ctor === Boolean) {
      return value.valueOf();
    }
  }
  return value;
};

const validateBlobRefLengths = (blob: ExternalBlobRef): void => {
  if (!Number.isSafeInteger(blob.rawByteLength) || blob.rawByteLength < 0) {
    throw new RangeError(`Invalid ExternalBlobRef rawByteLength for ${blob.fileKey}: ${blob.rawByteLength}`);
  }
  if (!Number.isSafeInteger(blob.textByteLength) || blob.textByteLength < 0) {
    throw new RangeError(`Invalid ExternalBlobRef textByteLength for ${blob.fileKey}: ${blob.textByteLength}`);
  }
  if (!Number.isSafeInteger(blob.jsonEscapedByteLength) || blob.jsonEscapedByteLength < 0) {
    throw new RangeError(`Invalid ExternalBlobRef jsonEscapedByteLength for ${blob.fileKey}: ${blob.jsonEscapedByteLength}`);
  }
};

const compileLazyJsonPlan = (rootValue: unknown): LazyJsonPlan => {
  const segments: JsonPlanSegment[] = [];
  const blobRefs: ExternalBlobRef[] = [];
  const activeStack = new Set<object>();
  let contentLength = 0;
  let literalBuffer = '';

  const addLength = (delta: number): void => {
    const next = contentLength + delta;
    if (!Number.isSafeInteger(next)) {
      throw new RangeError('JSON body exceeds safe content length');
    }
    contentLength = next;
  };

  const flushLiteral = (): void => {
    if (literalBuffer.length === 0) return;
    const encoded = textEncoder.encode(literalBuffer);
    literalBuffer = '';
    addLength(encoded.byteLength);
    segments.push({ kind: 'bytes', bytes: encoded });
  };

  const appendLiteral = (text: string): void => {
    literalBuffer += text;
    if (literalBuffer.length >= LITERAL_FLUSH_CHARS) {
      flushLiteral();
    }
  };

  const appendJsonStringContent = (text: string): void => {
    if (text.length === 0) return;
    if (text.length >= LARGE_INLINE_STRING_THRESHOLD_CHARS) {
      flushLiteral();
      let escapedBytes = 0;
      writeJsonStringContent(text, part => {
        escapedBytes += utf8ByteLength(part);
      });
      addLength(escapedBytes);
      segments.push({ kind: 'inline-string-content', text });
      return;
    }
    writeJsonStringContent(text, part => {
      appendLiteral(part);
    });
  };

  const appendLazyText = (lazy: LazyText): void => {
    appendLiteral('"');
    for (const chunk of lazy.chunks) {
      if (chunk.kind === 'inline') {
        appendJsonStringContent(chunk.text);
      } else {
        const { blob } = chunk;
        validateBlobRefLengths(blob);
        flushLiteral();
        addLength(blob.jsonEscapedByteLength);
        blobRefs.push(blob);
        segments.push({ kind: 'blob', blob });
      }
    }
    appendLiteral('"');
  };

  const visitReplaced = (value: unknown): void => {
    if (isLazyText(value)) {
      appendLazyText(value);
      return;
    }
    if (isRawNumber(value)) {
      appendLiteral((value as { readonly rawJSON: string }).rawJSON);
      return;
    }
    switch (typeof value) {
    case 'string':
      appendLiteral('"');
      appendJsonStringContent(value);
      appendLiteral('"');
      return;
    case 'number':
      appendLiteral(Number.isFinite(value) ? String(value) : 'null');
      return;
    case 'boolean':
      appendLiteral(value ? 'true' : 'false');
      return;
    case 'undefined':
      appendLiteral('null');
      return;
    case 'object':
      if (value === null) {
        appendLiteral('null');
        return;
      }
      break;
    default:
      throw new TypeError(`Do not know how to serialize a ${typeof value === 'bigint' ? 'BigInt' : typeof value}`);
    }

    if (activeStack.has(value)) {
      throw new TypeError('Converting circular structure to JSON');
    }
    activeStack.add(value);
    try {
      if (Array.isArray(value)) {
        appendLiteral('[');
        for (let i = 0; i < value.length; i += 1) {
          if (i > 0) appendLiteral(',');
          visitReplaced(replaceJsonValue(value[i]));
        }
        appendLiteral(']');
        return;
      }

      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      appendLiteral('{');
      let first = true;
      for (const key of keys) {
        const entry = replaceJsonValue(record[key]);
        if (entry === undefined) continue;
        if (!first) appendLiteral(',');
        first = false;
        appendLiteral('"');
        appendJsonStringContent(key);
        appendLiteral('":');
        visitReplaced(entry);
      }
      appendLiteral('}');
    } finally {
      activeStack.delete(value);
    }
  };

  visitReplaced(replaceJsonValue(rootValue));
  flushLiteral();

  return { segments, blobRefs, contentLength };
};

type PrefetchOutcome =
  | { readonly ok: true; readonly stream: ReadableStream<Uint8Array> | null }
  | { readonly ok: false; readonly error: unknown };

interface PrefetchSlot {
  readonly promise: Promise<PrefetchOutcome>;
  readonly settled: PrefetchOutcome | null;
}

interface ActiveBlobState {
  readonly blob: ExternalBlobRef;
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly hasher: ReturnType<typeof sha256.create>;
  rawBytesRead: number;
  emittedBytes: number;
  readonly utf8Decoder: TextDecoder | null;
  readonly base64Remainder: Uint8Array | null;
  base64RemainderLen: number;
}

interface ActiveInlineStringState {
  readonly text: string;
  offset: number;
}

const cancelReaderQuietly = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason: unknown,
): Promise<void> => {
  try {
    await reader.cancel(reason);
  } catch {
    // Stream may already be errored or closed.
  } finally {
    reader.releaseLock();
  }
};

const cancelStreamQuietly = async (
  stream: ReadableStream<Uint8Array>,
  reason: unknown,
): Promise<void> => {
  try {
    await stream.cancel(reason);
  } catch {
    // Stream may already be errored, locked, or closed.
  }
};

const emitUtf8EscapedText = (
  text: string,
  onBytes: (bytes: Uint8Array) => void,
): void => {
  writeJsonStringContent(text, part => {
    if (part.length <= UTF8_ENCODE_SLICE_CHARS) {
      const encoded = textEncoder.encode(part);
      if (encoded.byteLength > 0) onBytes(encoded);
      return;
    }
    for (let offset = 0; offset < part.length;) {
      const end = sliceEndOutsideSurrogatePair(part, offset, UTF8_ENCODE_SLICE_CHARS);
      const encoded = textEncoder.encode(part.slice(offset, end));
      if (encoded.byteLength > 0) onBytes(encoded);
      offset = end;
    }
  });
};

const emitBase64Chunk = (
  blobState: ActiveBlobState,
  chunk: Uint8Array,
  onBytes: (bytes: Uint8Array) => void,
): void => {
  const remainder = blobState.base64Remainder!;
  const remLen = blobState.base64RemainderLen;
  const total = remLen + chunk.byteLength;

  if (total < 3) {
    remainder.set(chunk, remLen);
    blobState.base64RemainderLen = total;
    return;
  }

  let offset = 0;
  if (remLen > 0) {
    const need = 3 - remLen;
    const triplet = new Uint8Array(3);
    triplet.set(remainder.subarray(0, remLen), 0);
    triplet.set(chunk.subarray(0, need), remLen);
    offset = need;

    const restLen = chunk.byteLength - offset;
    const firstBlockLen = Math.min(restLen - (restLen % 3), BASE64_ENCODE_BLOCK_BYTES);
    const firstPart = firstBlockLen > 0
      ? encodeBase64(triplet) + encodeBase64(chunk.subarray(offset, offset + firstBlockLen))
      : encodeBase64(triplet);
    onBytes(textEncoder.encode(firstPart));
    offset += firstBlockLen;
  }

  const remaining = chunk.byteLength - offset;
  const mainLen = remaining - (remaining % 3);
  const mainEnd = offset + mainLen;
  while (offset < mainEnd) {
    const blockEnd = Math.min(offset + BASE64_ENCODE_BLOCK_BYTES, mainEnd);
    onBytes(textEncoder.encode(encodeBase64(chunk.subarray(offset, blockEnd))));
    offset = blockEnd;
  }

  const tailLen = chunk.byteLength - offset;
  if (tailLen > 0) {
    remainder.set(chunk.subarray(offset), 0);
  }
  blobState.base64RemainderLen = tailLen;
};

const openLazyJsonStream = (
  plan: LazyJsonPlan,
  fileStore: LazyTextBlobStore,
): ReadableStream<Uint8Array> => {
  let segmentIndex = 0;
  let closed = false;
  let closeReason: unknown;
  let cleanupPromise: Promise<void> | null = null;

  const pendingChunks: Array<Uint8Array | undefined> = [];
  let pendingHead = 0;

  let nextPrefetchIndex = 0;
  let activeWindowCount = 0;
  const prefetchQueue: PrefetchSlot[] = [];

  let activeBlob: ActiveBlobState | null = null;
  let activeInlineString: ActiveInlineStringState | null = null;

  const enqueuePending = (bytes: Uint8Array): void => {
    if (bytes.byteLength > 0) pendingChunks.push(bytes);
  };

  const shiftPending = (): Uint8Array | null => {
    if (pendingHead >= pendingChunks.length) return null;
    const chunk = pendingChunks[pendingHead]!;
    pendingChunks[pendingHead] = undefined;
    pendingHead += 1;
    if (pendingHead >= pendingChunks.length) {
      pendingChunks.length = 0;
      pendingHead = 0;
    }
    return chunk;
  };

  // Attaches settlement handlers immediately so early prefetch rejections never
  // surface as unhandled promise rejections and late-resolving streams cancel
  // themselves if the outer stream closed while `getStream()` was in flight.
  const startPrefetchSlot = (blob: ExternalBlobRef): PrefetchSlot => {
    let settled: PrefetchOutcome | null = null;
    let rawPromise: Promise<ReadableStream<Uint8Array> | null>;
    try {
      rawPromise = fileStore.getStream(blob.fileKey);
    } catch (error) {
      settled = { ok: false, error };
      return {
        promise: Promise.resolve(settled),
        get settled() { return settled; },
      };
    }
    const promise = rawPromise.then(
      (stream): PrefetchOutcome => {
        const outcome: PrefetchOutcome = { ok: true, stream };
        settled = outcome;
        if (closed && stream !== null) {
          void cancelStreamQuietly(stream, closeReason);
        }
        return outcome;
      },
      (error: unknown): PrefetchOutcome => {
        const outcome: PrefetchOutcome = { ok: false, error };
        settled = outcome;
        return outcome;
      },
    );
    return {
      promise,
      get settled() { return settled; },
    };
  };

  const refillPrefetch = (): void => {
    while (!closed && nextPrefetchIndex < plan.blobRefs.length && activeWindowCount < LAZY_JSON_PREFETCH_WINDOW) {
      const blob = plan.blobRefs[nextPrefetchIndex]!;
      nextPrefetchIndex += 1;
      activeWindowCount += 1;
      prefetchQueue.push(startPrefetchSlot(blob));
    }
  };

  const cleanup = (reason: unknown): Promise<void> => {
    if (cleanupPromise !== null) return cleanupPromise;
    closed = true;
    closeReason = reason;
    pendingChunks.length = 0;
    pendingHead = 0;
    activeInlineString = null;

    const tasks: Promise<void>[] = [];
    if (activeBlob !== null) {
      const reader = activeBlob.reader;
      activeBlob = null;
      tasks.push(cancelReaderQuietly(reader, reason));
    }
    while (prefetchQueue.length > 0) {
      const slot = prefetchQueue.shift()!;
      const outcome = slot.settled;
      if (outcome !== null && outcome.ok && outcome.stream !== null) {
        tasks.push(cancelStreamQuietly(outcome.stream, reason));
      }
    }
    cleanupPromise = Promise.all(tasks).then(() => {});
    return cleanupPromise;
  };

  const emitVerifiedBlobBytes = (blobState: ActiveBlobState, bytes: Uint8Array): void => {
    blobState.emittedBytes += bytes.byteLength;
    const { blob } = blobState;
    if (blob.encoding === 'base64-binary') {
      if (blobState.emittedBytes > blob.textByteLength || blobState.emittedBytes > blob.jsonEscapedByteLength) {
        throw new HttpBodySourceError(
          `External lazy-text base64 length mismatch for ${blob.fileKey}: exceeded declared length (${blob.textByteLength}/${blob.jsonEscapedByteLength})`,
        );
      }
    } else if (blobState.emittedBytes > blob.jsonEscapedByteLength) {
      throw new HttpBodySourceError(
        `External lazy-text JSON-escaped length mismatch for ${blob.fileKey}: exceeded declared length (${blob.jsonEscapedByteLength})`,
      );
    }
    enqueuePending(bytes);
  };

  const finalizeActiveBlob = (blobState: ActiveBlobState): void => {
    const { blob } = blobState;
    if (blobState.rawBytesRead !== blob.rawByteLength) {
      throw new HttpBodySourceError(
        `External lazy-text blob size mismatch for ${blob.fileKey}: expected ${blob.rawByteLength}, got ${blobState.rawBytesRead}`,
      );
    }

    let utf8Tail = '';
    if (blob.encoding === 'utf8') {
      try {
        utf8Tail = blobState.utf8Decoder!.decode();
      } catch (cause) {
        throw new HttpBodySourceError(
          `External lazy-text blob contains invalid UTF-8 at EOF: ${blob.fileKey}`,
          { cause },
        );
      }
    }

    const actualSha256 = encodeHex(blobState.hasher.digest());
    if (actualSha256 !== blob.sha256) {
      throw new HttpBodySourceError(`External lazy-text blob hash mismatch for ${blob.fileKey}`);
    }

    if (blob.encoding === 'base64-binary') {
      let tailBytes: Uint8Array | null = null;
      if (blobState.base64RemainderLen > 0) {
        tailBytes = textEncoder.encode(
          encodeBase64(blobState.base64Remainder!.subarray(0, blobState.base64RemainderLen)),
        );
        blobState.emittedBytes += tailBytes.byteLength;
      }
      if (blobState.emittedBytes !== blob.textByteLength || blobState.emittedBytes !== blob.jsonEscapedByteLength) {
        throw new HttpBodySourceError(
          `External lazy-text base64 length mismatch for ${blob.fileKey}: expected ${blob.textByteLength}/${blob.jsonEscapedByteLength}, got ${blobState.emittedBytes}`,
        );
      }
      if (tailBytes !== null) enqueuePending(tailBytes);
      return;
    }

    const tailChunks: Uint8Array[] = [];
    if (utf8Tail.length > 0) {
      emitUtf8EscapedText(utf8Tail, bytes => {
        blobState.emittedBytes += bytes.byteLength;
        tailChunks.push(bytes);
      });
    }
    if (blobState.emittedBytes !== blob.jsonEscapedByteLength) {
      throw new HttpBodySourceError(
        `External lazy-text JSON-escaped length mismatch for ${blob.fileKey}: expected ${blob.jsonEscapedByteLength}, got ${blobState.emittedBytes}`,
      );
    }
    for (const chunk of tailChunks) enqueuePending(chunk);
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return;
      try {
        refillPrefetch();

        for (;;) {
          const queued = shiftPending();
          if (queued !== null) {
            controller.enqueue(queued);
            return;
          }

          if (activeInlineString !== null) {
            const end = sliceEndOutsideSurrogatePair(
              activeInlineString.text,
              activeInlineString.offset,
              UTF8_ENCODE_SLICE_CHARS,
            );
            const slice = activeInlineString.text.slice(activeInlineString.offset, end);
            activeInlineString.offset = end;
            if (end >= activeInlineString.text.length) {
              activeInlineString = null;
            }
            emitUtf8EscapedText(slice, enqueuePending);
            continue;
          }

          if (activeBlob !== null) {
            const blobState = activeBlob;
            let step: ReadableStreamReadResult<Uint8Array>;
            try {
              step = await blobState.reader.read();
            } catch (cause) {
              if (closed) return;
              throw new HttpBodySourceError(
                `Failed reading external lazy-text blob stream ${blobState.blob.fileKey}`,
                { cause },
              );
            }
            if (closed) return;

            if (step.done) {
              activeBlob = null;
              blobState.reader.releaseLock();
              activeWindowCount -= 1;
              finalizeActiveBlob(blobState);
              refillPrefetch();
              continue;
            }

            const chunk = step.value;
            if (!(chunk instanceof Uint8Array)) {
              throw new HttpBodySourceError(
                `External lazy-text blob stream yielded a non-Uint8Array chunk: ${blobState.blob.fileKey}`,
              );
            }
            if (chunk.byteLength === 0) continue;

            blobState.rawBytesRead += chunk.byteLength;
            if (blobState.rawBytesRead > blobState.blob.rawByteLength) {
              throw new HttpBodySourceError(
                `External lazy-text blob size mismatch for ${blobState.blob.fileKey}: exceeded expected ${blobState.blob.rawByteLength} bytes`,
              );
            }
            blobState.hasher.update(chunk);

            if (blobState.blob.encoding === 'base64-binary') {
              emitBase64Chunk(blobState, chunk, bytes => {
                emitVerifiedBlobBytes(blobState, bytes);
              });
            } else {
              let decoded: string;
              try {
                decoded = blobState.utf8Decoder!.decode(chunk, { stream: true });
              } catch (cause) {
                throw new HttpBodySourceError(
                  `External lazy-text blob contains invalid UTF-8: ${blobState.blob.fileKey}`,
                  { cause },
                );
              }
              if (decoded.length > 0) {
                emitUtf8EscapedText(decoded, bytes => {
                  emitVerifiedBlobBytes(blobState, bytes);
                });
              }
            }
            continue;
          }

          if (segmentIndex >= plan.segments.length) {
            closed = true;
            controller.close();
            return;
          }

          const segment = plan.segments[segmentIndex]!;
          segmentIndex += 1;

          if (segment.kind === 'bytes') {
            controller.enqueue(segment.bytes);
            return;
          }

          if (segment.kind === 'inline-string-content') {
            activeInlineString = { text: segment.text, offset: 0 };
            continue;
          }

          const slot = prefetchQueue[0]!;
          const outcome = await slot.promise;
          if (closed) return;
          prefetchQueue.shift();

          if (!outcome.ok) {
            throw new HttpBodySourceError(
              `Failed to open external lazy-text blob stream ${segment.blob.fileKey}`,
              { cause: outcome.error },
            );
          }
          if (outcome.stream === null) {
            throw new HttpBodySourceError(`External lazy-text blob missing: ${segment.blob.fileKey}`);
          }

          let reader: ReadableStreamDefaultReader<Uint8Array>;
          try {
            reader = outcome.stream.getReader();
          } catch (cause) {
            throw new HttpBodySourceError(
              `Failed to acquire reader for external lazy-text blob stream ${segment.blob.fileKey}`,
              { cause },
            );
          }

          activeBlob = {
            blob: segment.blob,
            reader,
            hasher: sha256.create(),
            rawBytesRead: 0,
            emittedBytes: 0,
            // Preserve leading U+FEFF verbatim to invert `TextEncoder.encode()` and match `jsonEscapedByteLength`.
            utf8Decoder: segment.blob.encoding === 'utf8'
              ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
              : null,
            base64Remainder: segment.blob.encoding === 'base64-binary'
              ? new Uint8Array(2)
              : null,
            base64RemainderLen: 0,
          };
        }
      } catch (error) {
        if (closed) return;
        const bodySourceError = error instanceof HttpBodySourceError
          ? error
          : new HttpBodySourceError(
              error instanceof Error ? error.message : String(error),
              { cause: error },
            );
        await cleanup(bodySourceError);
        throw bodySourceError;
      }
    },
    async cancel(reason) {
      await cleanup(reason);
    },
  }, { highWaterMark: 0 });
};

export const createLazyJsonReplayableBody = (
  value: unknown,
  fileStore: LazyTextBlobStore,
): ReplayableBody => {
  const plan = compileLazyJsonPlan(value);
  return {
    contentLength: plan.contentLength,
    open: () => openLazyJsonStream(plan, fileStore),
  };
};
