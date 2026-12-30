import { encodeMultipartBody } from './multipart.ts';
import {
  UpstreamContractError,
  type HttpResponseHead,
} from './types.ts';
import type { ReplayableBody } from '@floway-dev/http';
import { jsonReplayableBody } from '@floway-dev/json';
import {
  isJsonObject,
  parseJSONWithRawNumbers,
  type LazyTextBlobStore,
} from '@floway-dev/json-shared';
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
  isJsonMediaType,
  type BufferedHttpBody,
  type HttpRequestBody,
} from '@floway-dev/protocols/common';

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

export const DEFAULT_BODY_SNIPPET_MAX_CHARS = 1024;
export const EMPTY_BODY_SNIPPET = '<empty>';

export const formatBodyTextSnippet = (
  text: string,
  maxChars = DEFAULT_BODY_SNIPPET_MAX_CHARS,
): string => {
  if (text.length === 0) return EMPTY_BODY_SNIPPET;
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}...[truncated]`;
  }
  return text;
};

export const formatBufferedBodySnippet = (
  body: BufferedHttpBody,
  maxChars = DEFAULT_BODY_SNIPPET_MAX_CHARS,
): string => {
  switch (body.kind) {
  case 'none':
    return EMPTY_BODY_SNIPPET;
  case 'text':
    return formatBodyTextSnippet(body.text, maxChars);
  case 'bytes':
    return formatBodyTextSnippet(forgivingUtf8Decoder.decode(body.bytes), maxChars);
  case 'json':
    return formatBodyTextSnippet(JSON.stringify(body.value), maxChars);
  }
};

// Lossless HTTP body decoding preserving raw JSON numbers (`JSON.rawJSON`)
// and non-UTF-8 binary payloads into structured `BufferedHttpBody` variants.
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
      return { kind: 'bytes', bytes: toOwnedBytes(input) };
    }
  }

  const hasContentType = contentType !== undefined && contentType !== null && contentType.trim() !== '';
  const isJsonContentType = hasContentType && isJsonMediaType(contentType);
  if (hasContentType && !isJsonContentType) {
    return { kind: 'text', text };
  }

  const trimmed = text.trim();
  if (trimmed.length > 0) {
    try {
      const parsed = parseJSONWithRawNumbers(trimmed);
      if (isJsonContentType || isJsonObject(parsed) || Array.isArray(parsed)) {
        return { kind: 'json', value: parsed };
      }
    } catch {
      // Non-JSON payload falls through to text.
    }
  }

  return { kind: 'text', text };
};

export const decodeJsonObjectFromBufferedBody = <T = Record<string, unknown>>(
  body: BufferedHttpBody,
  head: HttpResponseHead,
): Result<T, UpstreamContractError> => {
  const contentType = getHeader(head.headers, 'content-type') ?? null;
  if (body.kind === 'none') {
    return err(new UpstreamContractError(
      `Upstream returned invalid JSON (${head.status}): empty body`,
      { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
    ));
  }
  if (body.kind === 'text') {
    const trimmed = body.text.trim();
    if (trimmed.length === 0) {
      return err(new UpstreamContractError(
        `Upstream returned invalid JSON (${head.status}): empty body`,
        { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
      ));
    }
    const snippet = formatBufferedBodySnippet(body);
    return err(new UpstreamContractError(
      `Upstream returned invalid JSON (${head.status}): ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
    ));
  }
  if (body.kind === 'bytes') {
    const snippet = formatBufferedBodySnippet(body);
    return err(new UpstreamContractError(
      `Upstream returned invalid JSON (${head.status}): ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
    ));
  }
  if (!isJsonObject(body.value)) {
    const snippet = formatBufferedBodySnippet(body);
    return err(new UpstreamContractError(
      `Upstream returned non-object JSON (${head.status}): ${snippet}`,
      { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
    ));
  }
  return ok(body.value as T);
};

export const serializeHttpRequestBody = (
  body: HttpRequestBody,
  headers: HttpHeaders,
  fileStore?: LazyTextBlobStore,
): { readonly body: ReplayableBody | undefined; readonly headers: HttpHeaders } => {
  switch (body.kind) {
  case 'none':
    return { body: undefined, headers };
  case 'json':
    return {
      body: jsonReplayableBody(body.value, fileStore),
      headers: hasHeader(headers, 'content-type')
        ? headers
        : setHeader(headers, 'content-type', 'application/json'),
    };
  case 'multipart': {
    const encoded = encodeMultipartBody(body.parts, fileStore);
    return {
      body: encoded.body,
      headers: setHeader(headers, 'content-type', encoded.contentType),
    };
  }
  }
};
