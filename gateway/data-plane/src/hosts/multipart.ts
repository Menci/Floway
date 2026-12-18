// Zero-copy RFC 7578 / WHATWG multipart/form-data parser operating directly on
// inbound body bytes via `Uint8Array.prototype.subarray`, avoiding intermediate
// `Response.formData()` / `File.arrayBuffer()` copies on multi-megabyte uploads.
// https://www.rfc-editor.org/rfc/rfc7578
// https://fetch.spec.whatwg.org/#body-mixin

import { isTextualMediaType, type HttpMultipartPart } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();

type BufferIndexOfView = {
  indexOf(needle: Uint8Array, byteOffset: number): number;
};

type BufferStatic = {
  from(buffer: ArrayBufferLike, byteOffset: number, length: number): BufferIndexOfView;
};

const nodeBufferCtor = (globalThis as { readonly Buffer?: BufferStatic }).Buffer;

const indexOfBytes = (haystack: Uint8Array, needle: Uint8Array, fromIndex: number): number => {
  if (needle.byteLength === 0 || fromIndex < 0 || fromIndex > haystack.byteLength - needle.byteLength) {
    return -1;
  }
  if (nodeBufferCtor !== undefined) {
    return nodeBufferCtor
      .from(haystack.buffer, haystack.byteOffset, haystack.byteLength)
      .indexOf(needle, fromIndex);
  }
  const first = needle[0]!;
  const needleLen = needle.byteLength;
  const limit = haystack.byteLength - needleLen;
  let pos = fromIndex;
  while (pos <= limit) {
    const found = haystack.indexOf(first, pos);
    if (found === -1 || found > limit) return -1;
    let matched = true;
    for (let j = 1; j < needleLen; j += 1) {
      if (haystack[found + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return found;
    pos = found + 1;
  }
  return -1;
};

const extractBoundary = (contentType: string): string | null => {
  const match = /;\s*boundary=(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(contentType);
  if (match === null) return null;
  const raw = match[1] !== undefined
    ? match[1].replace(/\\(.)/g, '$1')
    : match[2];
  if (raw === undefined) return null;
  const trimmed = raw.trimEnd();
  return trimmed.length > 0 ? trimmed : null;
};

const decodeDispositionValue = (raw: string): string =>
  raw.replace(/%0D/gi, '\r').replace(/%0A/gi, '\n').replace(/%22/gi, '"');

const parseContentDisposition = (
  value: string,
): { readonly kind: 'ok'; readonly name: string; readonly filename: string | undefined }
  | { readonly kind: 'fallback' }
  | { readonly kind: 'invalid' } => {
  const semi = value.indexOf(';');
  const dispositionType = (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase();
  if (dispositionType !== 'form-data') return { kind: 'invalid' };
  if (semi === -1) return { kind: 'invalid' };

  let name: string | undefined;
  let filename: string | undefined;
  let cursor = semi + 1;
  const len = value.length;

  while (cursor < len) {
    while (cursor < len && (value[cursor] === ' ' || value[cursor] === '\t' || value[cursor] === ';')) {
      cursor += 1;
    }
    if (cursor >= len) break;

    const eq = value.indexOf('=', cursor);
    if (eq === -1) break;
    const paramName = value.slice(cursor, eq).trim().toLowerCase();
    cursor = eq + 1;

    if (paramName.endsWith('*')) {
      // Delegate RFC 5987 extended-charset parameters to the runtime parser.
      return { kind: 'fallback' };
    }

    let paramValue: string;
    if (cursor < len && value[cursor] === '"') {
      cursor += 1;
      let out = '';
      let closed = false;
      while (cursor < len) {
        const ch = value[cursor]!;
        if (ch === '\\' && cursor + 1 < len) {
          out += value[cursor + 1]!;
          cursor += 2;
          continue;
        }
        if (ch === '"') {
          cursor += 1;
          closed = true;
          break;
        }
        out += ch;
        cursor += 1;
      }
      if (!closed) return { kind: 'invalid' };
      paramValue = decodeDispositionValue(out);
    } else {
      const nextSemi = value.indexOf(';', cursor);
      const end = nextSemi === -1 ? len : nextSemi;
      paramValue = decodeDispositionValue(value.slice(cursor, end).trim());
      cursor = end;
    }

    if (paramName === 'name') name = paramValue;
    else if (paramName === 'filename') filename = paramValue;
  }

  if (name === undefined) return { kind: 'invalid' };
  return { kind: 'ok', name, filename };
};

const isBoundaryTerminator = (bytes: Uint8Array, pos: number): boolean => {
  if (pos >= bytes.byteLength) return true;
  if (bytes[pos] === 45 && pos + 1 < bytes.byteLength && bytes[pos + 1] === 45) return true;
  let cursor = pos;
  while (cursor < bytes.byteLength && (bytes[cursor] === 32 || bytes[cursor] === 9)) cursor += 1;
  if (cursor >= bytes.byteLength) return true;
  if (bytes[cursor] === 10) return true;
  return bytes[cursor] === 13 && cursor + 1 < bytes.byteLength && bytes[cursor + 1] === 10;
};

const findNextBoundary = (
  bytes: Uint8Array,
  delimiter: Uint8Array,
  fromIndex: number,
): { readonly bodyEnd: number; readonly afterDelimiter: number } | null => {
  let cursor = fromIndex;
  while (cursor <= bytes.byteLength - delimiter.byteLength) {
    const hit = indexOfBytes(bytes, delimiter, cursor);
    if (hit === -1) return null;
    const after = hit + delimiter.byteLength;
    if (hit > fromIndex && bytes[hit - 1] === 10 && isBoundaryTerminator(bytes, after)) {
      const bodyEnd = hit - 1 > fromIndex && bytes[hit - 2] === 13 ? hit - 2 : hit - 1;
      return { bodyEnd, afterDelimiter: after };
    }
    cursor = hit + 1;
  }
  return null;
};

export type ZeroCopyMultipartResult =
  | { readonly kind: 'ok'; readonly parts: readonly HttpMultipartPart[] }
  | { readonly kind: 'fallback' }
  | { readonly kind: 'invalid' };

export const parseMultipartZeroCopy = (
  bytes: Uint8Array,
  contentType: string,
): ZeroCopyMultipartResult => {
  const boundary = extractBoundary(contentType);
  if (boundary === null) return { kind: 'invalid' };

  const delimiter = textEncoder.encode(`--${boundary}`);

  let pos = -1;
  let searchFrom = 0;
  while (searchFrom <= bytes.byteLength - delimiter.byteLength) {
    const hit = indexOfBytes(bytes, delimiter, searchFrom);
    if (hit === -1) break;
    const atLineStart = hit === 0 || bytes[hit - 1] === 10;
    if (atLineStart && isBoundaryTerminator(bytes, hit + delimiter.byteLength)) {
      pos = hit + delimiter.byteLength;
      break;
    }
    searchFrom = hit + 1;
  }
  if (pos === -1) return { kind: 'invalid' };

  const parts: HttpMultipartPart[] = [];

  while (pos < bytes.byteLength) {
    if (bytes[pos] === 45 && pos + 1 < bytes.byteLength && bytes[pos + 1] === 45) {
      return { kind: 'ok', parts };
    }

    // Skip optional RFC 2046 transport padding before the header block CRLF/LF.
    while (pos < bytes.byteLength && (bytes[pos] === 32 || bytes[pos] === 9)) pos += 1;
    if (bytes[pos] === 13 && pos + 1 < bytes.byteLength && bytes[pos + 1] === 10) {
      pos += 2;
    } else if (bytes[pos] === 10) {
      pos += 1;
    } else {
      return { kind: 'invalid' };
    }

    // Read part headers line-by-line until an empty line terminates the block.
    let dispositionValue: string | undefined;
    let partContentType: string | undefined;
    let headerClosed = false;

    while (pos < bytes.byteLength) {
      const lf = bytes.indexOf(10, pos);
      if (lf === -1) return { kind: 'invalid' };
      const lineEnd = lf > pos && bytes[lf - 1] === 13 ? lf - 1 : lf;
      if (lineEnd === pos) {
        pos = lf + 1;
        headerClosed = true;
        break;
      }
      const line = forgivingUtf8Decoder.decode(bytes.subarray(pos, lineEnd));
      const colon = line.indexOf(':');
      if (colon !== -1) {
        const headerName = line.slice(0, colon).trim().toLowerCase();
        const headerVal = line.slice(colon + 1).trim();
        if (headerName === 'content-disposition') {
          dispositionValue = headerVal;
        } else if (headerName === 'content-type') {
          partContentType = headerVal;
        }
      }
      pos = lf + 1;
    }
    if (!headerClosed || dispositionValue === undefined) return { kind: 'invalid' };

    const disposition = parseContentDisposition(dispositionValue);
    if (disposition.kind !== 'ok') return disposition;

    const bodyStart = pos;
    const next = findNextBoundary(bytes, delimiter, bodyStart);
    if (next === null) return { kind: 'invalid' };

    const bodySlice = bytes.subarray(bodyStart, next.bodyEnd);
    const contentTypeMeta = partContentType === undefined ? {} : { contentType: partContentType };
    if (disposition.filename !== undefined) {
      parts.push({
        name: disposition.name,
        ...contentTypeMeta,
        value: {
          name: disposition.filename,
          mediaType: partContentType ?? 'text/plain',
          bytes: bodySlice,
        },
      });
    } else if (partContentType !== undefined && !isTextualMediaType(partContentType)) {
      parts.push({
        name: disposition.name,
        ...contentTypeMeta,
        value: {
          name: '',
          mediaType: partContentType,
          bytes: bodySlice,
        },
      });
    } else {
      let decoded: string | undefined;
      try {
        decoded = fatalUtf8Decoder.decode(bodySlice);
      } catch {
        decoded = undefined;
      }
      if (decoded !== undefined) {
        parts.push({
          name: disposition.name,
          ...contentTypeMeta,
          value: decoded,
        });
      } else {
        parts.push({
          name: disposition.name,
          ...contentTypeMeta,
          value: {
            name: '',
            mediaType: partContentType ?? 'application/octet-stream',
            bytes: bodySlice,
          },
        });
      }
    }

    pos = next.afterDelimiter;
  }

  return { kind: 'invalid' };
};
