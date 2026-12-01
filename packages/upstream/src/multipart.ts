import type { MultipartFile } from '@floway-dev/protocols/common';

export interface MultipartFormField {
  readonly name: string;
  readonly value: string | MultipartFile;
}

export interface EncodedHttpBody {
  readonly contentType: string;
  readonly body: Uint8Array;
}

const textEncoder = new TextEncoder();
const CRLF = textEncoder.encode('\r\n');

// WHATWG HTML multipart/form-data escaping for field names and filenames:
// https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#multipart-form-data
const escapeDispositionParam = (value: string): string =>
  value.replaceAll('\r', '%0D').replaceAll('\n', '%0A').replaceAll('"', '%22');

const defaultBoundary = (): string => `----FlowayBoundary${crypto.randomUUID().replaceAll('-', '')}`;

const concatSegments = (segments: readonly Uint8Array[], totalBytes: number): Uint8Array => {
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const segment of segments) {
    output.set(segment, offset);
    offset += segment.byteLength;
  }
  return output;
};

// RFC 7578 synchronous byte-valued multipart/form-data encoder:
// https://www.rfc-editor.org/rfc/rfc7578
export const encodeMultipartFormData = (
  fields: readonly MultipartFormField[],
): EncodedHttpBody => {
  const boundary = defaultBoundary();
  const segments: Uint8Array[] = [];
  let totalBytes = 0;
  const push = (bytes: Uint8Array): void => {
    segments.push(bytes);
    totalBytes += bytes.byteLength;
  };

  for (const field of fields) {
    const escapedName = escapeDispositionParam(field.name);
    if (typeof field.value === 'string') {
      push(textEncoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapedName}"\r\n\r\n${field.value}\r\n`,
      ));
    } else {
      const mediaType = field.value.mediaType.length > 0 ? field.value.mediaType : 'application/octet-stream';
      if (/[\r\n]/.test(mediaType)) {
        throw new TypeError(`Invalid multipart file mediaType: ${JSON.stringify(field.value.mediaType)}`);
      }
      const escapedFilename = escapeDispositionParam(field.value.name);
      push(textEncoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${escapedName}"; filename="${escapedFilename}"\r\nContent-Type: ${mediaType}\r\n\r\n`,
      ));
      push(field.value.bytes);
      push(CRLF);
    }
  }

  push(textEncoder.encode(`--${boundary}--\r\n`));

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: concatSegments(segments, totalBytes),
  };
};
