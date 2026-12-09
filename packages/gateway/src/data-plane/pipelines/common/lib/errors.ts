import type { BufferedDownstreamHttpBody } from '../space.ts';
import {
  filterHeaders,
  getHeader,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { isJsonMediaType } from '@floway-dev/protocols/common';
import type {
  HttpResponseHead,
  UpstreamError,
} from '@floway-dev/upstream';

const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const forgivingUtf8Decoder = new TextDecoder();

// Headers that intermediaries must strip, that describe transport framing we
// re-encode, or that would bind an upstream session cookie to a gateway client.
const BLOCKED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
  'set-cookie',
  'set-cookie2',
]);

export interface FilterResponseHeadersOptions {
  readonly stripContentType?: boolean;
}

export const filterResponseHeaders = (
  headers: HttpHeaders,
  options: FilterResponseHeadersOptions = {},
): HttpHeaders =>
  filterHeaders(headers, name => {
    const lower = name.toLowerCase();
    if (BLOCKED_RESPONSE_HEADERS.has(lower)) return false;
    if (options.stripContentType === true && lower === 'content-type') return false;
    return true;
  });

export interface RenderUpstreamErrorOptions {
  readonly wrapNonJson: (text: string, status: number) => unknown;
}

export interface RenderedHttpError {
  readonly head: HttpResponseHead;
  readonly body: BufferedDownstreamHttpBody;
}

const classifyJsonErrorBytes = (
  bytes: Uint8Array,
  contentType: string | null,
): { readonly isJson: true } | { readonly isJson: false; readonly text: string } => {
  if (bytes.byteLength === 0) return { isJson: false, text: '' };

  let text: string;
  try {
    text = fatalUtf8Decoder.decode(bytes);
  } catch {
    return { isJson: false, text: forgivingUtf8Decoder.decode(bytes) };
  }

  const trimmed = text.trim();
  if (trimmed.length > 0) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        (contentType !== null && contentType !== '' && isJsonMediaType(contentType))
        || (typeof parsed === 'object' && parsed !== null)
      ) {
        return { isJson: true };
      }
    } catch {
      // Non-JSON payload falls through to protocol error wrapping.
    }
  }

  return { isJson: false, text };
};

// Preserves upstream status and safe headers, relaying valid JSON error bytes
// verbatim without parse/re-serialization and wrapping non-JSON bodies in the
// client protocol's JSON error envelope.
export const renderUpstreamErrorResponse = (
  error: UpstreamError,
  options: RenderUpstreamErrorOptions,
): RenderedHttpError => {
  if (error.kind === 'transport') {
    throw error.error;
  }

  const { status, headers: rawHeaders } = error.head;
  const contentType = getHeader(rawHeaders, 'content-type') ?? null;
  const filtered = filterResponseHeaders(rawHeaders);
  const classified = classifyJsonErrorBytes(error.body, contentType);

  if (classified.isJson) {
    const headers = contentType !== null && isJsonMediaType(contentType)
      ? filtered
      : setHeader(filtered, 'content-type', 'application/json');
    return {
      head: { status, headers },
      body: { kind: 'bytes', bytes: error.body },
    };
  }

  const wrapped = options.wrapNonJson(classified.text, status);
  return {
    head: {
      status,
      headers: setHeader(filtered, 'content-type', 'application/json'),
    },
    body: { kind: 'json', value: wrapped },
  };
};

export interface OpenAIApiErrorExtra {
  readonly param?: string;
  readonly code?: string | null;
}

export const openaiApiErrorPayload = (
  message: string,
  type = 'invalid_request_error',
  extra?: OpenAIApiErrorExtra,
): Record<string, unknown> => ({
  error: {
    message,
    type,
    ...(extra?.param !== undefined ? { param: extra.param } : {}),
    ...(extra?.code !== undefined ? { code: extra.code } : {}),
  },
});
