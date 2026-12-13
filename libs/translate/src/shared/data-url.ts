import { TranslateInputException } from './input-error.ts';
import {
  concatTextValues,
  createLazyText,
  isLazyText,
  matchInlineDataUrlPrefix,
  type LazyText,
  type TextValue,
} from '@floway-dev/protocols/common';

const DATA_URL = /^data:([^,]*),([\s\S]*)$/i;
const DATA_URL_HEADER = /^data:([^,]*)$/i;
const BASE64_MARKER = ';base64';
const TEXT_ENCODER = new TextEncoder();

export const isDataURL = (value: TextValue): boolean => {
  if (typeof value === 'string') return /^data:/i.test(value);
  if (matchInlineDataUrlPrefix(value) !== null) return true;
  const first = value.chunks[0];
  return first?.kind === 'inline' && /^data:/i.test(first.text);
};

export const urlScheme = (value: TextValue): string => {
  if (typeof value === 'string') {
    const colon = value.indexOf(':');
    return colon === -1 ? '' : value.slice(0, colon).toLowerCase();
  }
  const first = value.chunks[0];
  if (first?.kind !== 'inline') return '';
  const colon = first.text.indexOf(':');
  return colon === -1 ? '' : first.text.slice(0, colon).toLowerCase();
};

export const toBase64DataURL = (mediaType: string, data: TextValue): TextValue =>
  concatTextValues(`data:${mediaType};base64,`, data);

export interface ParsedDataURL {
  readonly media_type?: string;
  readonly data: TextValue;
}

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

const hasInlinePercent = (value: TextValue): boolean =>
  typeof value === 'string'
    ? value.includes('%')
    : value.chunks.some(chunk => chunk.kind === 'inline' && chunk.text.includes('%'));

const parseLazyDataURL = (url: LazyText): ParsedDataURL => {
  const matched = matchInlineDataUrlPrefix(url);
  if (matched !== null) {
    if (typeof matched.rest === 'string') return parseDataURL(`${matched.header}${matched.rest}`);
    if (hasInlinePercent(matched.rest)) {
      throw new TranslateInputException('Percent-encoded base64 data URLs with lazy blobs are not supported.');
    }
    const mediaType = matched.header.slice('data:'.length, -`${BASE64_MARKER},`.length);
    return {
      ...(mediaType === '' ? {} : { media_type: mediaType }),
      data: matched.rest,
    };
  }

  const first = url.chunks[0];
  if (first?.kind !== 'inline') {
    throw new TranslateInputException('Expected a data URL, got a lazy text value without a data URL prefix.');
  }
  const comma = first.text.indexOf(',');
  if (comma === -1) {
    throw new TranslateInputException(`Expected a data URL, got '${first.text.slice(0, 32)}'.`);
  }
  const headerMatch = DATA_URL_HEADER.exec(first.text.slice(0, comma));
  if (headerMatch === null) {
    throw new TranslateInputException(`Expected a data URL, got '${first.text.slice(0, 32)}'.`);
  }
  const header = headerMatch[1]!;
  if (!header.toLowerCase().endsWith(BASE64_MARKER)) {
    throw new TranslateInputException('Non-base64 data URLs with lazy blobs are not supported.');
  }
  const tail = first.text.slice(comma + 1);
  const rest = createLazyText([
    ...(tail.length > 0 ? [{ kind: 'inline' as const, text: tail }] : []),
    ...url.chunks.slice(1),
  ]);
  if (typeof rest === 'string') return parseDataURL(`${first.text.slice(0, comma + 1)}${rest}`);
  if (hasInlinePercent(rest)) {
    throw new TranslateInputException('Percent-encoded base64 data URLs with lazy blobs are not supported.');
  }
  const mediaType = header.slice(0, -BASE64_MARKER.length);
  const normalizedMediaType = mediaType.startsWith(';') ? `text/plain${mediaType}` : mediaType;
  return {
    ...(normalizedMediaType === '' ? {} : { media_type: normalizedMediaType }),
    data: rest,
  };
};

export const parseDataURL = (url: TextValue): ParsedDataURL => {
  if (isLazyText(url)) return parseLazyDataURL(url);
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
