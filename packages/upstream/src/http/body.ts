import { encodeMultipartBody } from './multipart.ts';
import { hasHeader, setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import {
  encodeJsonBody,
  isJsonMediaType,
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
