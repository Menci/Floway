import { encodeJsonBody } from './json.ts';
import { encodeMultipartFormData } from './multipart.ts';
import type { DownstreamHttpResponseBody } from '../pipeline/http.ts';
import { hasHeader, setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  isMultipartFormDataMediaType,
  parseJSONWithRawNumbers,
  type HttpMultipartPart,
  type HttpRequestBody,
  type UploadedFile,
} from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();

export const toOwnedBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const fileToUploadedFile = async (file: File): Promise<UploadedFile> => ({
  name: file.name,
  mediaType: file.type,
  bytes: new Uint8Array(await file.arrayBuffer()),
});

export const parseBufferedHttpBody = (
  bytes: Uint8Array | null,
  contentType?: string | null,
): Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }> => {
  if (bytes === null || bytes.byteLength === 0) return { kind: 'none' };

  let text: string;
  try {
    text = fatalUtf8Decoder.decode(bytes);
  } catch {
    return { kind: 'text', text: forgivingUtf8Decoder.decode(bytes) };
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

export const parseHttpRequestBody = async (
  bytes: Uint8Array | null,
  contentType?: string | null,
): Promise<HttpRequestBody> => {
  if (bytes === null || bytes.byteLength === 0) return { kind: 'none' };

  if (contentType !== undefined && contentType !== null && isMultipartFormDataMediaType(contentType)) {
    try {
      const form = await new Response(toOwnedBytes(bytes), {
        headers: { 'content-type': contentType },
      }).formData();
      const parts: HttpMultipartPart[] = [];
      for (const [name, value] of form.entries()) {
        parts.push({
          name,
          value: value instanceof File ? await fileToUploadedFile(value) : value,
        });
      }
      return { kind: 'multipart', parts };
    } catch {
      return { kind: 'text', text: forgivingUtf8Decoder.decode(bytes) };
    }
  }

  let text: string;
  try {
    text = fatalUtf8Decoder.decode(bytes);
  } catch {
    return { kind: 'text', text: forgivingUtf8Decoder.decode(bytes) };
  }

  const trimmed = text.trim();
  if (trimmed.length > 0) {
    try {
      return { kind: 'json', value: parseJSONWithRawNumbers(trimmed) };
    } catch {
      // Malformed JSON falls through to text so endpoints emit protocol-native 400 errors.
    }
  }

  return { kind: 'text', text };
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
    const encoded = encodeMultipartFormData(body.parts);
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

export const serializeBufferedHttpResponseBody = (
  body: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>,
): Uint8Array<ArrayBuffer> | null => {
  switch (body.kind) {
  case 'none':
    return null;
  case 'json':
    return toOwnedBytes(encodeJsonBody(body.value));
  case 'text':
    return toOwnedBytes(textEncoder.encode(body.text));
  }
};
