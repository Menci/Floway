import { encodeMultipartBody } from './multipart.ts';
import {
  abortedHttpTransportFailure,
  UpstreamContractError,
  type HttpCaptureRecorder,
  type HttpResponseHead,
  type HttpTransportFailure,
} from './types.ts';
import { HttpTransportError, isAbortError } from '@floway-dev/http';
import {
  err,
  getHeader,
  hasHeader,
  ok,
  setHeader,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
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

export const formatBufferedBodySnippet = (
  body: BufferedHttpBody,
  maxChars = 1024,
): string => {
  if (body.kind === 'none') return '<empty>';
  const text = body.kind === 'text' ? body.text : JSON.stringify(body.value);
  if (text.length === 0) return '<empty>';
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}...[truncated]`;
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

export const parseJsonObjectFromBufferedBody = <T = Record<string, unknown>>(
  body: BufferedHttpBody,
  head: HttpResponseHead,
): T => {
  const contentType = getHeader(head.headers, 'content-type') ?? null;
  if (body.kind === 'none') {
    throw new UpstreamContractError(
      `Upstream returned invalid JSON (${head.status}): empty body`,
      { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
    );
  }
  if (body.kind === 'text') {
    const trimmed = body.text.trim();
    if (trimmed.length === 0) {
      throw new UpstreamContractError(
        `Upstream returned invalid JSON (${head.status}): empty body`,
        { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
      );
    }
    const snippet = formatBufferedBodySnippet(body);
    throw new UpstreamContractError(
      `Upstream returned invalid JSON (${head.status}): ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
    );
  }
  if (!isJsonObject(body.value)) {
    const snippet = formatBufferedBodySnippet(body);
    throw new UpstreamContractError(
      `Upstream returned non-object JSON (${head.status}): ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
    );
  }
  return body.value as T;
};

export interface SerializedHttpRequestBody {
  readonly body: Uint8Array<ArrayBuffer> | undefined;
  readonly headers: HttpHeaders;
}

export const serializeHttpRequestBody = (
  body: HttpRequestBody,
  headers: HttpHeaders,
): SerializedHttpRequestBody => {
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

export const readResponseBytes = async (
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  recorder?: HttpCaptureRecorder,
): Promise<Result<Uint8Array, HttpTransportFailure>> => {
  if (signal.aborted) {
    if (body !== null) void body.cancel(signal.reason).catch(() => {});
    recorder?.cancel(signal.reason);
    return err(abortedHttpTransportFailure(signal));
  }

  if (body === null) {
    recorder?.finish();
    return ok(new Uint8Array(0));
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let cancelledByAbort = false;
  let reachedEof = false;
  let recorderTerminated = false;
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
          recorderTerminated = true;
          recorder?.cancel(signal.aborted ? signal.reason : error);
          return err(abortedHttpTransportFailure(signal, error));
        }
        recorderTerminated = true;
        recorder?.fail(error);
        return err({
          kind: 'transport',
          error: error instanceof Error ? error : new HttpTransportError(error),
        });
      }

      if (step.done) {
        // Cancelling a WHATWG ReadableStreamDefaultReader resolves pending
        // reads with `{ done: true }`, so track abort-initiated cancel to
        // avoid misclassifying cancellation as natural EOF.
        if (cancelledByAbort || signal.aborted) {
          recorderTerminated = true;
          recorder?.cancel(signal.reason);
          return err(abortedHttpTransportFailure(signal));
        }
        reachedEof = true;
        recorderTerminated = true;
        recorder?.finish();
        return ok(concatChunks(chunks, totalBytes));
      }

      recorder?.recordChunk(step.value);
      if (step.value.byteLength > 0) {
        chunks.push(step.value);
        totalBytes += step.value.byteLength;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!recorderTerminated) {
      recorder?.cancel(cancelledByAbort ? signal.reason : undefined);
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
