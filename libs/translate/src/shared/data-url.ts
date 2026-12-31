import type { IRInputMedia } from '../ir/input/types.ts';
import { TranslateInputException } from './input-error.ts';
import {
  createLazyText,
  isLazyText,
  lazy,
  type LazyText,
  type TextValue,
} from '@floway-dev/json-shared';

const DATA_URL = /^data:([^,]*),([\s\S]*)$/i;
const DATA_URL_HEADER = /^data:([^,]*)$/i;
const BASE64_MARKER = ';base64';
const TEXT_ENCODER = new TextEncoder();

const leadingInlineText = (value: TextValue): string =>
  typeof value === 'string'
    ? value
    : value.chunks[0]?.kind === 'inline' ? value.chunks[0].text : '';

export const isDataURL = (value: TextValue): boolean =>
  /^data:/i.test(leadingInlineText(value));

export const urlScheme = (value: TextValue): string => {
  const leading = leadingInlineText(value);
  const colon = leading.indexOf(':');
  return colon === -1 ? '' : leading.slice(0, colon).toLowerCase();
};

export const toBase64DataURL = (mediaType: string, data: TextValue): TextValue =>
  lazy`data:${mediaType};base64,${data}`;

export interface ParsedDataURL {
  readonly media_type?: string;
  readonly data: TextValue;
}

export const inlineDataUrlOf = (
  media: Extract<IRInputMedia, { source_kind: 'data' | 'base64' }>,
  requireMediaType = true,
): TextValue => {
  if (media.source_kind === 'data') {
    return !requireMediaType || isDataURL(media.data)
      ? media.data
      : toBase64DataURL('application/octet-stream', media.data);
  }
  return media.media_type === undefined && !requireMediaType
    ? media.data
    : toBase64DataURL(media.media_type ?? 'application/octet-stream', media.data);
};

export const inlineBytesOf = (
  media: Extract<IRInputMedia, { source_kind: 'data' | 'base64' }>,
): ParsedDataURL =>
  media.source_kind === 'base64'
    ? media
    : isDataURL(media.data) ? parseDataURL(media.data) : { data: media.data };

const bytesOfPercentEncodedData = (value: string): number[] => {
  const bytes: number[] = [];
  for (let index = 0; index < value.length;) {
    const encoded = value[index] === '%' ? value.slice(index + 1, index + 3) : '';
    if (/^[0-9a-f]{2}$/i.test(encoded)) {
      bytes.push(Number.parseInt(encoded, 16));
      index += 3;
      continue;
    }
    const codePoint = value.codePointAt(index)!;
    bytes.push(...TEXT_ENCODER.encode(String.fromCodePoint(codePoint)));
    index += codePoint > 0xffff ? 2 : 1;
  }
  return bytes;
};

const stringOfBytes = (bytes: readonly number[]): string => {
  let value = '';
  for (const byte of bytes) value += String.fromCharCode(byte);
  return value;
};

// Canonical base64 data URLs split their headers inline at spill time, so
// `tryParseLazyDataURL` strips the header synchronously in memory. If a future
// path needs to strip non-inline prefixes from spilled blobs without unspilling
// the remainder, combine `readLazyTextPrefix` with a `dropPrefix` primitive on
// `LazyText`.
const tryParseLazyDataURL = (url: LazyText): ParsedDataURL | null => {
  const first = url.chunks[0];
  if (first?.kind !== 'inline') return null;
  const comma = first.text.indexOf(',');
  if (comma === -1) return null;
  const header = DATA_URL_HEADER.exec(first.text.slice(0, comma))?.[1];
  if (!header?.toLowerCase().endsWith(BASE64_MARKER)) return null;
  const trailingChunks = url.chunks.slice(1);
  if (trailingChunks.some(chunk => chunk.kind === 'blob' && chunk.blob.encoding !== 'base64-binary')) return null;
  const tail = first.text.slice(comma + 1);
  if (tail.includes('%') || trailingChunks.some(chunk => chunk.kind === 'inline' && chunk.text.includes('%'))) return null;
  const rest = createLazyText([
    ...(tail.length > 0 ? [{ kind: 'inline' as const, text: tail }] : []),
    ...trailingChunks,
  ]);
  const mediaType = header.slice(0, -BASE64_MARKER.length);
  const normalizedMediaType = mediaType.startsWith(';') ? `text/plain${mediaType}` : mediaType;
  return {
    ...(normalizedMediaType === '' ? {} : { media_type: normalizedMediaType }),
    data: rest,
  };
};

export const dataUrlNeedsUnspill = (value: TextValue): value is LazyText =>
  isLazyText(value) && isDataURL(value) && tryParseLazyDataURL(value) === null;

export const parseDataURL = (url: TextValue): ParsedDataURL => {
  if (isLazyText(url)) {
    const parsed = tryParseLazyDataURL(url);
    if (parsed === null) {
      throw new TranslateInputException('Lazy data URL requires unspilling before parsing.');
    }
    return parsed;
  }
  const match = DATA_URL.exec(url);
  if (match === null) throw new TranslateInputException(`Expected a data URL, got '${url.slice(0, 32)}'.`);
  const header = match[1]!;
  const body = match[2]!;
  const encodedAsBase64 = header.toLowerCase().endsWith(BASE64_MARKER);
  const mediaType = encodedAsBase64 ? header.slice(0, -BASE64_MARKER.length) : header;
  const normalizedMediaType = mediaType.startsWith(';') ? `text/plain${mediaType}` : mediaType;
  const data = encodedAsBase64 && !body.includes('%')
    ? body
    : encodedAsBase64
      ? stringOfBytes(bytesOfPercentEncodedData(body))
      : btoa(stringOfBytes(bytesOfPercentEncodedData(body)));
  return {
    ...(normalizedMediaType === '' ? {} : { media_type: normalizedMediaType }),
    data,
  };
};
