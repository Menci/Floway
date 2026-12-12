// Streaming RFC 7578 multipart/form-data serializer returning a ReplayableBody
// without copying uploaded file bytes into one contiguous buffer. Avoids Blob
// and FormData allocation so uploaded files remain plain immutable bytes across
// retries and pipeline handoffs.
// https://www.rfc-editor.org/rfc/rfc7578
// https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#multipart-form-data

import type { ReplayableBody } from '@floway-dev/http';
import type { HttpMultipartPart } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();
const CRLF = textEncoder.encode('\r\n');

const escapeQuotedParameter = (value: string): string =>
  value.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');

const validateMediaType = (mediaType: string): string => {
  if (mediaType === '') return 'application/octet-stream';
  if (/[\r\n]/.test(mediaType)) {
    throw new TypeError(`Invalid multipart Content-Type value: ${JSON.stringify(mediaType)}`);
  }
  return mediaType;
};

const containsBytes = (haystack: Uint8Array, needle: Uint8Array): boolean => {
  if (needle.byteLength === 0 || haystack.byteLength < needle.byteLength) return false;
  const first = needle[0]!;
  const limit = haystack.byteLength - needle.byteLength;
  for (let i = 0; i <= limit; i += 1) {
    if (haystack[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < needle.byteLength; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
};

const randomBoundary = (): string => {
  const random = new Uint8Array(16);
  crypto.getRandomValues(random);
  let hex = '';
  for (const byte of random) hex += byte.toString(16).padStart(2, '0');
  return `----FlowayFormBoundary${hex}`;
};

const pickSafeBoundary = (payloads: readonly Uint8Array[]): string => {
  while (true) {
    const boundary = randomBoundary();
    const delimiter = textEncoder.encode(`--${boundary}`);
    if (!payloads.some(payload => containsBytes(payload, delimiter))) {
      return boundary;
    }
  }
};

export const encodeMultipartBody = (
  entries: readonly HttpMultipartPart[],
): { readonly body: ReplayableBody; readonly contentType: string } => {
  const encodedParts: { readonly header: Uint8Array; readonly payload: Uint8Array }[] = [];
  const payloads: Uint8Array[] = [];

  for (const entry of entries) {
    const escapedName = escapeQuotedParameter(entry.name);
    if (typeof entry.value === 'string') {
      const header = textEncoder.encode(
        `Content-Disposition: form-data; name="${escapedName}"\r\n\r\n`,
      );
      const payload = textEncoder.encode(entry.value);
      encodedParts.push({ header, payload });
      payloads.push(payload);
    } else {
      const escapedFilename = escapeQuotedParameter(entry.value.name);
      const mediaType = validateMediaType(entry.value.mediaType);
      const header = textEncoder.encode(
        `Content-Disposition: form-data; name="${escapedName}"; filename="${escapedFilename}"\r\nContent-Type: ${mediaType}\r\n\r\n`,
      );
      encodedParts.push({ header, payload: entry.value.bytes });
      payloads.push(entry.value.bytes);
    }
  }

  const boundary = pickSafeBoundary(payloads);
  const openingDelimiter = textEncoder.encode(`--${boundary}\r\n`);
  const closingDelimiter = textEncoder.encode(`--${boundary}--\r\n`);

  const chunks: Uint8Array[] = [];
  for (const part of encodedParts) {
    chunks.push(openingDelimiter, part.header);
    if (part.payload.byteLength > 0) {
      chunks.push(part.payload);
    }
    chunks.push(CRLF);
  }
  chunks.push(closingDelimiter);

  let contentLength = 0;
  for (const chunk of chunks) {
    contentLength += chunk.byteLength;
    if (!Number.isSafeInteger(contentLength)) {
      throw new RangeError('Multipart body exceeds safe content length');
    }
  }

  const body: ReplayableBody = {
    contentLength,
    open: () => {
      let index = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (index >= chunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(chunks[index]!);
          index += 1;
        },
      });
    },
  };

  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
};
