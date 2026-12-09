import { encodeMultipartBody } from './multipart.ts';
import {
  UpstreamContractError,
  type HttpExchangeCapture,
  type HttpResponseHead,
} from './types.ts';
import { HttpTransportError, isAbortError, signalAbortReason } from '@floway-dev/http';
import { getHeader, hasHeader, setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import {
  encodeJsonBody,
  isJsonMediaType,
  isJsonObject,
  parseJSONWithRawNumbers,
  type BufferedHttpBody,
  type HttpRequestBody,
} from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();

const toOwnedBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const concatChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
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

export const formatDiagnosticSnippet = (
  bytes: Uint8Array,
  maxChars = 1024,
  truncatedInput = false,
): string => {
  if (bytes.byteLength === 0) return '<empty>';
  // A single UTF-16 code unit takes at most 4 UTF-8 bytes, so slicing above
  // `maxChars * 4` bounds allocation for oversized non-JSON responses.
  const byteCap = maxChars * 4;
  const bounded = bytes.byteLength > byteCap ? bytes.subarray(0, byteCap) : bytes;
  const text = forgivingUtf8Decoder.decode(bounded);
  if (text.length === 0) return '<empty>';
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}...[truncated]`;
  }
  if (truncatedInput || bytes.byteLength > byteCap) {
    return `${text}...[truncated]`;
  }
  return text;
};

export const parseBufferedHttpBody = (
  input: Uint8Array | string | null,
  contentType?: string | null,
): BufferedHttpBody => {
  if (input === null) return { kind: 'none' };

  let text: string;
  if (typeof input === 'string') {
    if (input.length === 0) return { kind: 'none' };
    text = input;
  } else {
    if (input.byteLength === 0) return { kind: 'none' };
    try {
      text = fatalUtf8Decoder.decode(input);
    } catch {
      return { kind: 'text', text: forgivingUtf8Decoder.decode(input) };
    }
  }

  const trimmed = text.trim();
  if (trimmed.length > 0) {
    try {
      const parsed = parseJSONWithRawNumbers(trimmed);
      if (
        (contentType !== undefined && contentType !== null && contentType !== '' && isJsonMediaType(contentType))
        || (typeof parsed === 'object' && parsed !== null)
      ) {
        return { kind: 'json', value: parsed };
      }
    } catch {
      // Non-JSON payload falls through to text.
    }
  }

  return { kind: 'text', text };
};

export const parseJsonScalarBody = <T = Record<string, unknown>>(
  bytes: Uint8Array,
  head: HttpResponseHead,
): T => {
  const contentType = getHeader(head.headers, 'content-type') ?? null;
  if (bytes.byteLength === 0) {
    throw new UpstreamContractError(
      `Upstream returned invalid JSON (${head.status}): empty body`,
      { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
    );
  }

  let text: string;
  try {
    text = fatalUtf8Decoder.decode(bytes);
  } catch (cause) {
    const snippet = formatDiagnosticSnippet(bytes);
    throw new UpstreamContractError(
      `Upstream returned invalid UTF-8 JSON (${head.status}): ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers, cause },
    );
  }

  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new UpstreamContractError(
      `Upstream returned invalid JSON (${head.status}): empty body`,
      { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
    );
  }

  let parsed: unknown;
  try {
    parsed = parseJSONWithRawNumbers(trimmed);
  } catch (cause) {
    const snippet = formatDiagnosticSnippet(bytes);
    throw new UpstreamContractError(
      `Upstream returned invalid JSON (${head.status}): ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers, cause },
    );
  }

  if (!isJsonObject(parsed)) {
    const snippet = formatDiagnosticSnippet(bytes);
    throw new UpstreamContractError(
      `Upstream returned non-object JSON (${head.status}): ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
    );
  }

  return parsed as T;
};

export interface SerializedRequestWire {
  readonly body: Uint8Array<ArrayBuffer> | undefined;
  readonly headers: HttpHeaders;
}

export const serializeHttpRequestBody = (
  body: HttpRequestBody,
  headers: HttpHeaders,
): SerializedRequestWire => {
  switch (body.kind) {
  case 'none':
    return { body: undefined, headers };
  case 'json':
    return {
      body: toOwnedBytes(encodeJsonBody(body.value)),
      headers: hasHeader(headers, 'content-type')
        ? headers
        : setHeader(headers, 'content-type', 'application/json'),
    };
  case 'multipart': {
    const encoded = encodeMultipartBody(body.parts);
    return {
      body: toOwnedBytes(encoded.body),
      headers: setHeader(headers, 'content-type', encoded.contentType),
    };
  }
  case 'text':
    return {
      body: toOwnedBytes(textEncoder.encode(body.text)),
      headers,
    };
  }
};

export type ReadResponseBytesResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: Error };

export const readResponseBytes = async (
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  capture?: HttpExchangeCapture,
): Promise<ReadResponseBytesResult> => {
  if (signal.aborted) {
    if (body !== null) void body.cancel(signal.reason).catch(() => {});
    capture?.cancel(signal.reason);
    throw signalAbortReason(signal);
  }

  if (body === null) {
    capture?.finish();
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let cancelledByAbort = false;
  let reachedEof = false;
  let captureTerminated = false;
  const cancelState: { promise: Promise<void> | null } = { promise: null };

  const onAbort = (): void => {
    cancelledByAbort = true;
    cancelState.promise = reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (error) {
        if (cancelledByAbort || signal.aborted || isAbortError(error)) {
          cancelledByAbort = true;
          captureTerminated = true;
          capture?.cancel(signal.aborted ? signal.reason : error);
          throw signal.aborted ? signalAbortReason(signal) : error;
        }
        captureTerminated = true;
        capture?.fail(error);
        return {
          ok: false,
          error: error instanceof Error ? error : new HttpTransportError(error),
        };
      }

      if (step.done) {
        // Cancelling a WHATWG ReadableStreamDefaultReader resolves pending
        // reads with `{ done: true }`, so track abort-initiated cancel to
        // avoid misclassifying cancellation as natural EOF.
        if (cancelledByAbort || signal.aborted) {
          captureTerminated = true;
          capture?.cancel(signal.reason);
          throw signalAbortReason(signal);
        }
        reachedEof = true;
        captureTerminated = true;
        capture?.finish();
        return { ok: true, bytes: concatChunks(chunks, totalBytes) };
      }

      capture?.recordChunk(step.value);
      if (step.value.byteLength > 0) {
        chunks.push(step.value);
        totalBytes += step.value.byteLength;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!captureTerminated) {
      capture?.cancel(cancelledByAbort ? signal.reason : undefined);
    }
    if (cancelState.promise !== null) {
      await cancelState.promise;
    } else if (!reachedEof && !cancelledByAbort) {
      try {
        await reader.cancel();
      } catch {
        // Underlying stream already closed or errored.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  }
};

export const readDiagnosticSnippet = async (
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  capture?: HttpExchangeCapture,
  maxBytes = 4096,
  maxChars = 1024,
): Promise<string> => {
  if (signal.aborted) {
    if (body !== null) void body.cancel(signal.reason).catch(() => {});
    capture?.cancel(signal.reason);
    throw signalAbortReason(signal);
  }

  if (body === null) {
    capture?.cancel();
    return '<empty>';
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let collected = 0;
  let truncatedByBytes = false;
  let cancelledByAbort = false;
  let reachedEof = false;
  let readFailed = false;
  let captureTerminated = false;
  const cancelState: { promise: Promise<void> | null } = { promise: null };

  const onAbort = (): void => {
    cancelledByAbort = true;
    cancelState.promise = reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (collected < maxBytes) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (error) {
        if (cancelledByAbort || signal.aborted || isAbortError(error)) {
          cancelledByAbort = true;
          captureTerminated = true;
          capture?.cancel(signal.aborted ? signal.reason : error);
          throw signal.aborted ? signalAbortReason(signal) : error;
        }
        readFailed = true;
        break;
      }

      if (step.done) {
        if (cancelledByAbort || signal.aborted) {
          captureTerminated = true;
          capture?.cancel(signal.reason);
          throw signalAbortReason(signal);
        }
        reachedEof = true;
        break;
      }

      const chunk = step.value;
      if (chunk.byteLength === 0) continue;

      const remaining = maxBytes - collected;
      if (chunk.byteLength > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        collected += remaining;
        truncatedByBytes = true;
        break;
      }

      chunks.push(chunk);
      collected += chunk.byteLength;
      if (collected >= maxBytes) {
        truncatedByBytes = true;
        break;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!captureTerminated) {
      capture?.cancel(cancelledByAbort ? signal.reason : undefined);
    }
    if (cancelState.promise !== null) {
      await cancelState.promise;
    } else if (!reachedEof && !cancelledByAbort) {
      try {
        await reader.cancel();
      } catch {
        // Underlying stream already closed or errored.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  }

  if (readFailed && collected === 0) return '<unreadable>';
  if (collected === 0) return '<empty>';
  return formatDiagnosticSnippet(concatChunks(chunks, collected), maxChars, truncatedByBytes);
};
