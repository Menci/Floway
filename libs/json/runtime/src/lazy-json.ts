import { HttpBodySourceError, type ReplayableBody } from '@floway-dev/http';
import {
  emitJsonStringContentBytes,
  encodeBase64,
  isLazyText,
  isRawNumber,
  jsonEscapedStringUtf8ByteLength,
  sliceEndOutsideSurrogatePair,
  type ExternalBlobRef,
  type LazyText,
  type LazyTextBlobRange,
  type LazyTextBlobStore,
} from '@floway-dev/json-shared';
import { createSha256Hasher, VerifiedBlobError, type Sha256Hasher } from '@floway-dev/platform';

const LAZY_JSON_PREFETCH_WINDOW = 4;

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

interface BlobReadRun {
  readonly fileKey: string;
  range: LazyTextBlobRange | undefined;
  readonly blobs: ExternalBlobRef[];
}

interface LazyJsonPlan {
  readonly segments: readonly JsonPlanSegment[];
  readonly blobRuns: readonly BlobReadRun[];
  readonly contentLength: number;
}

// Mirrors `jsonByteChunks`'s `replaceJsonValue` so `toJSON`, omitted
// functions/symbols, and boxed primitives match byte-for-byte.
const replaceJsonValue = (raw: unknown, key: string): unknown => {
  let value = raw;
  if (
    value !== null
    && value !== undefined
    && !isLazyText(value)
    && !isRawNumber(value)
    && typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    value = (value as { toJSON: (propertyKey: string) => unknown }).toJSON(key);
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
  if (
    blob.byteOffset !== undefined
    && (
      !Number.isSafeInteger(blob.byteOffset)
      || blob.byteOffset < 0
      || !Number.isSafeInteger(blob.byteOffset + blob.rawByteLength)
    )
  ) {
    throw new RangeError(`Invalid ExternalBlobRef byteOffset for ${blob.fileKey}: ${blob.byteOffset}`);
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
  const blobRuns: BlobReadRun[] = [];
  const activeStack = new Set<object>();
  let contentLength = 0;
  let literalBuffer = '';

  const appendBlobToRuns = (blob: ExternalBlobRef): void => {
    if (blob.byteOffset === undefined) {
      blobRuns.push({ fileKey: blob.fileKey, range: undefined, blobs: [blob] });
      return;
    }
    const previous = blobRuns[blobRuns.length - 1];
    if (
      previous !== undefined
      && previous.fileKey === blob.fileKey
      && previous.range !== undefined
      && previous.range.offset + previous.range.length === blob.byteOffset
      && Number.isSafeInteger(previous.range.length + blob.rawByteLength)
    ) {
      previous.range = {
        offset: previous.range.offset,
        length: previous.range.length + blob.rawByteLength,
      };
      previous.blobs.push(blob);
      return;
    }
    blobRuns.push({
      fileKey: blob.fileKey,
      range: { offset: blob.byteOffset, length: blob.rawByteLength },
      blobs: [blob],
    });
  };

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
      addLength(jsonEscapedStringUtf8ByteLength(text));
      segments.push({ kind: 'inline-string-content', text });
      return;
    }
    appendLiteral(NEEDS_JSON_ESCAPE_PATTERN.test(text) ? JSON.stringify(text).slice(1, -1) : text);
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
        appendBlobToRuns(blob);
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
      appendLiteral(value.rawJSON);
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
          visitReplaced(replaceJsonValue(value[i], String(i)));
        }
        appendLiteral(']');
        return;
      }

      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      appendLiteral('{');
      let first = true;
      for (const key of keys) {
        const entry = replaceJsonValue(record[key], key);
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

  visitReplaced(replaceJsonValue(rootValue, ''));
  flushLiteral();

  return { segments, blobRuns, contentLength };
};

type PrefetchOutcome =
  | { readonly ok: true; readonly stream: ReadableStream<Uint8Array> | null }
  | { readonly ok: false; readonly error: unknown };

interface PrefetchSlot {
  readonly run: BlobReadRun;
  readonly promise: Promise<PrefetchOutcome>;
  readonly settled: PrefetchOutcome | null;
}

interface ActiveBlobRun {
  readonly run: BlobReadRun;
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  blobIndex: number;
  carry: Uint8Array | null;
}

interface ActiveBlobState {
  readonly blob: ExternalBlobRef;
  readonly hasher: Sha256Hasher;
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

const openJsonStream = (
  plan: LazyJsonPlan,
  fileStore?: LazyTextBlobStore,
): ReadableStream<Uint8Array> => {
  let segmentIndex = 0;
  let closed = false;
  let closeReason: unknown;
  let cleanupPromise: Promise<void> | null = null;

  const pendingChunks: Array<Uint8Array | undefined> = [];
  let pendingHead = 0;

  let nextPrefetchRunIndex = 0;
  let activeWindowCount = 0;
  const prefetchQueue: PrefetchSlot[] = [];

  let activeRun: ActiveBlobRun | null = null;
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
  const startPrefetchSlot = (run: BlobReadRun): PrefetchSlot => {
    let settled: PrefetchOutcome | null = null;
    let rawPromise: Promise<ReadableStream<Uint8Array> | null>;
    try {
      rawPromise = run.range === undefined
        ? fileStore!.getStream(run.fileKey)
        : fileStore!.getStream(run.fileKey, run.range);
    } catch (error) {
      settled = { ok: false, error };
      return {
        run,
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
      run,
      promise,
      get settled() { return settled; },
    };
  };

  const refillPrefetch = (): void => {
    while (!closed && nextPrefetchRunIndex < plan.blobRuns.length && activeWindowCount < LAZY_JSON_PREFETCH_WINDOW) {
      const run = plan.blobRuns[nextPrefetchRunIndex]!;
      nextPrefetchRunIndex += 1;
      activeWindowCount += 1;
      prefetchQueue.push(startPrefetchSlot(run));
    }
  };

  const cleanup = (reason: unknown): Promise<void> => {
    if (cleanupPromise !== null) return cleanupPromise;
    closed = true;
    closeReason = reason;
    pendingChunks.length = 0;
    pendingHead = 0;
    activeInlineString = null;
    activeBlob = null;

    const tasks: Promise<void>[] = [];
    if (activeRun !== null) {
      const reader = activeRun.reader;
      activeRun = null;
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
      emitJsonStringContentBytes(utf8Tail, bytes => {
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

  const feedBlobBytes = (blobState: ActiveBlobState, chunk: Uint8Array): void => {
    if (chunk.byteLength === 0) return;
    blobState.rawBytesRead += chunk.byteLength;
    blobState.hasher.update(chunk);
    if (blobState.blob.encoding === 'base64-binary') {
      emitBase64Chunk(blobState, chunk, bytes => {
        emitVerifiedBlobBytes(blobState, bytes);
      });
      return;
    }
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
      emitJsonStringContentBytes(decoded, bytes => {
        emitVerifiedBlobBytes(blobState, bytes);
      });
    }
  };

  const readRunChunk = async (
    runState: ActiveBlobRun,
    fileKey: string,
  ): Promise<ReadableStreamReadResult<Uint8Array>> => {
    try {
      return await runState.reader.read();
    } catch (cause) {
      if (closed) return { done: true, value: undefined };
      if (cause instanceof VerifiedBlobError) throw cause;
      throw new HttpBodySourceError(
        `Failed reading external lazy-text blob stream ${fileKey}`,
        { cause },
      );
    }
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
            emitJsonStringContentBytes(slice, enqueuePending);
            continue;
          }

          if (activeBlob !== null) {
            const blobState = activeBlob;
            const runState = activeRun!;
            const { blob } = blobState;
            const remaining = blob.rawByteLength - blobState.rawBytesRead;

            if (remaining > 0) {
              let chunk: Uint8Array;
              if (runState.carry !== null) {
                chunk = runState.carry;
                runState.carry = null;
              } else {
                const step = await readRunChunk(runState, blob.fileKey);
                if (closed) return;
                if (step.done) {
                  throw new VerifiedBlobError(
                    `Blob size mismatch for ${blob.fileKey}: expected ${blob.rawByteLength}, got ${blobState.rawBytesRead}`,
                  );
                }
                if (!(step.value instanceof Uint8Array)) {
                  throw new VerifiedBlobError(
                    `Blob stream yielded a non-Uint8Array chunk: ${blob.fileKey}`,
                  );
                }
                if (step.value.byteLength === 0) continue;
                chunk = step.value;
              }

              if (chunk.byteLength > remaining) {
                runState.carry = chunk.subarray(remaining);
                feedBlobBytes(blobState, chunk.subarray(0, remaining));
              } else {
                feedBlobBytes(blobState, chunk);
              }
              continue;
            }

            const isLastInRun = runState.blobIndex === runState.run.blobs.length - 1;
            if (isLastInRun) {
              if (runState.carry !== null && runState.carry.byteLength > 0) {
                throw new VerifiedBlobError(
                  `Blob size mismatch for ${blob.fileKey}: exceeded expected ${blob.rawByteLength} bytes`,
                );
              }
              for (;;) {
                const step = await readRunChunk(runState, blob.fileKey);
                if (closed) return;
                if (step.done) break;
                if (!(step.value instanceof Uint8Array)) {
                  throw new VerifiedBlobError(
                    `Blob stream yielded a non-Uint8Array chunk: ${blob.fileKey}`,
                  );
                }
                if (step.value.byteLength > 0) {
                  throw new VerifiedBlobError(
                    `Blob size mismatch for ${blob.fileKey}: exceeded expected ${blob.rawByteLength} bytes`,
                  );
                }
              }
              activeRun = null;
              runState.reader.releaseLock();
              activeWindowCount -= 1;
              refillPrefetch();
            } else {
              runState.blobIndex += 1;
            }

            const actualSha256 = blobState.hasher.digestHex();
            if (actualSha256 !== blob.sha256) {
              throw new VerifiedBlobError(`Blob hash mismatch for ${blob.fileKey}`);
            }

            activeBlob = null;
            finalizeActiveBlob(blobState);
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

          if (activeRun === null) {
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

            activeRun = {
              run: slot.run,
              reader,
              blobIndex: 0,
              carry: null,
            };
          }

          activeBlob = {
            blob: segment.blob,
            hasher: createSha256Hasher(),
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

export const jsonReplayableBody = (
  value: unknown,
  fileStore?: LazyTextBlobStore,
): ReplayableBody => {
  const plan = compileLazyJsonPlan(value);
  if (plan.blobRuns.length > 0 && fileStore === undefined) {
    throw new Error('Cannot serialize LazyText JSON body without a fileStore');
  }
  return {
    contentLength: plan.contentLength,
    open: () => openJsonStream(plan, fileStore),
  };
};
