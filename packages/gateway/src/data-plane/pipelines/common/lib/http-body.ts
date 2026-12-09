import type { BufferedDownstreamHttpBody } from '../space.ts';
import {
  encodeJsonBody,
  isMultipartFormDataMediaType,
  parseJSONWithRawNumbers,
  type HttpMultipartPart,
  type HttpRequestBody,
  type UploadedFile,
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

const fileToUploadedFile = async (file: File): Promise<UploadedFile> => ({
  name: file.name,
  mediaType: file.type,
  bytes: new Uint8Array(await file.arrayBuffer()),
});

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

export const serializeBufferedHttpResponseBody = (
  body: BufferedDownstreamHttpBody,
): Uint8Array<ArrayBuffer> | null => {
  switch (body.kind) {
  case 'none':
    return null;
  case 'json':
    return toOwnedBytes(encodeJsonBody(body.value));
  case 'text':
    return toOwnedBytes(textEncoder.encode(body.text));
  case 'bytes':
    return toOwnedBytes(body.bytes);
  }
};
