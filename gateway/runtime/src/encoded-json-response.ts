import { createEncodedResponse, getHttpContentEncoders } from '@floway-dev/platform';

const textEncoder = new TextEncoder();

// Ordered by compression ratio and encode latency on repetitive catalog JSON.
const PREFERRED_CONTENT_ENCODINGS = ['zstd', 'br', 'gzip', 'deflate'] as const;

// https://www.rfc-editor.org/rfc/rfc9110.html#section-12.4.2
const QVALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

const toOwnedBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const normalizeCoding = (coding: string): string => {
  const lowered = coding.toLowerCase();
  // https://www.rfc-editor.org/rfc/rfc9110.html#section-8.4.1.3
  return lowered === 'x-gzip' ? 'gzip' : lowered;
};

// Negotiates a response content coding from an Accept-Encoding header.
// https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.3
export const negotiateContentEncoding = (
  acceptEncoding: string | null | undefined,
  availableCodings: readonly string[],
): string | null => {
  if (!acceptEncoding || availableCodings.length === 0) return null;

  const explicit = new Map<string, number>();

  for (const rawPart of acceptEncoding.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;

    const segments = part.split(';');
    const rawCoding = segments[0]?.trim() ?? '';
    if (!rawCoding || /\s/.test(rawCoding)) continue;

    let weight = 1;
    let valid = true;
    for (let index = 1; index < segments.length; index++) {
      const param = segments[index]?.trim() ?? '';
      if (!param) continue;
      const eqIndex = param.indexOf('=');
      if (eqIndex === -1) {
        valid = false;
        break;
      }
      const key = param.slice(0, eqIndex).trim().toLowerCase();
      const value = param.slice(eqIndex + 1).trim();
      if (key === 'q') {
        if (!QVALUE_PATTERN.test(value)) {
          valid = false;
          break;
        }
        weight = Number(value);
      }
    }
    if (!valid) continue;

    const coding = normalizeCoding(rawCoding);
    const existing = explicit.get(coding);
    if (existing === undefined || weight > existing) {
      explicit.set(coding, weight);
    }
  }

  if (explicit.size === 0) return null;

  const wildcardWeight = explicit.get('*');
  let bestCoding: string | null = null;
  let bestWeight = 0;

  for (const coding of availableCodings) {
    const weight = explicit.get(coding) ?? wildcardWeight ?? 0;
    if (weight > bestWeight) {
      bestWeight = weight;
      bestCoding = coding;
    }
  }

  if (bestCoding === null) return null;

  const explicitIdentityWeight = explicit.get('identity');
  if (explicitIdentityWeight !== undefined && explicitIdentityWeight > bestWeight) {
    return null;
  }

  return bestCoding;
};

// https://www.rfc-editor.org/rfc/rfc9110.html#section-12.5.5
const appendVaryHeader = (headers: Headers, token: string): void => {
  const current = headers.get('vary');
  if (!current) {
    headers.set('vary', token);
    return;
  }
  const existing = current.split(',').map(entry => entry.trim().toLowerCase());
  if (existing.includes('*') || existing.includes(token.toLowerCase())) return;
  headers.set('vary', `${current}, ${token}`);
};

export const encodedJsonResponse = async (
  requestHeaders: Headers,
  data: unknown,
  init?: ResponseInit,
): Promise<Response> => {
  const rawBytes = toOwnedBytes(textEncoder.encode(JSON.stringify(data)));
  const headers = new Headers(init?.headers);
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  appendVaryHeader(headers, 'Accept-Encoding');

  const encoders = getHttpContentEncoders();
  const available = PREFERRED_CONTENT_ENCODINGS.filter(coding => encoders.has(coding));
  const encoding = rawBytes.byteLength > 0
    ? negotiateContentEncoding(requestHeaders.get('accept-encoding'), available)
    : null;

  const responseInit: ResponseInit = {
    status: init?.status ?? 200,
    ...(init?.statusText !== undefined ? { statusText: init.statusText } : {}),
    headers,
  };

  const encoder = encoding !== null ? encoders.get(encoding) : undefined;
  if (encoding !== null && encoder !== undefined) {
    const encodedBytes = toOwnedBytes(await encoder(rawBytes));
    headers.set('content-encoding', encoding);
    headers.set('content-length', String(encodedBytes.byteLength));
    return createEncodedResponse(encodedBytes, responseInit);
  }

  headers.set('content-length', String(rawBytes.byteLength));
  return new Response(rawBytes, responseInit);
};
