import {
  isSensitiveHeader,
  REDACTED_HEADER_VALUE,
  type DumpBody,
  type DumpRecord,
  type DumpResponseBody,
  type DumpUpstreamResponse,
  type StoredDumpRecord,
  type StoredDumpResponseBody,
  type StoredDumpUpstreamResponse,
} from '@floway-dev/gateway-contracts';
import { encodeBase64 } from '@floway-dev/json-shared';
import { isTextualMediaType } from '@floway-dev/protocols/common';

const contentTypeOf = (headers: ReadonlyArray<readonly [string, string]>): string =>
  headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '';

// The owner of a key may read the dump, but the upstream credentials in it
// belong to an operator who granted Model.Use, not to that key owner.
const redactSensitiveHeaders = (headers: ReadonlyArray<readonly [string, string]>): Array<[string, string]> =>
  headers.map(([name, value]) => [name, isSensitiveHeader(name) ? REDACTED_HEADER_VALUE : value]);

// Wire encoding decision: textual content-types try UTF-8 first and fall
// back to base64 when the bytes do not decode cleanly (a content-type
// that lied about being text).
export const encodeBodyForWire = (bytes: Uint8Array, contentType: string): DumpBody => {
  if (isTextualMediaType(contentType)) {
    try {
      return { encoding: 'utf8', data: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
    } catch {}
  }
  return { encoding: 'base64', data: encodeBase64(bytes) };
};

const tryDecodeUtf8Stream = async (stream: ReadableStream<Uint8Array>): Promise<string | null> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) {
        try {
          text += decoder.decode(value, { stream: true });
        } catch {
          await reader.cancel().catch(() => {});
          return null;
        }
      }
    }
    try {
      text += decoder.decode();
      return text;
    } catch {
      return null;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
};

const encodeBase64Stream = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader();
  const parts: string[] = [];
  let carry = new Uint8Array(0);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;

      let offset = 0;
      if (carry.byteLength > 0) {
        const needed = 3 - carry.byteLength;
        if (value.byteLength < needed) {
          const nextCarry = new Uint8Array(carry.byteLength + value.byteLength);
          nextCarry.set(carry, 0);
          nextCarry.set(value, carry.byteLength);
          carry = nextCarry;
          continue;
        }
        const triplet = new Uint8Array(3);
        triplet.set(carry, 0);
        triplet.set(value.subarray(0, needed), carry.byteLength);
        parts.push(encodeBase64(triplet));
        carry = new Uint8Array(0);
        offset = needed;
      }

      const remaining = value.byteLength - offset;
      const aligned = remaining - (remaining % 3);
      if (aligned > 0) {
        parts.push(encodeBase64(value.subarray(offset, offset + aligned)));
        offset += aligned;
      }
      if (offset < value.byteLength) {
        carry = value.slice(offset);
      }
    }
    if (carry.byteLength > 0) {
      parts.push(encodeBase64(carry));
    }
    return parts.join('');
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
};

export const encodeBodyStreamForWire = async (
  openStream: () => ReadableStream<Uint8Array>,
  contentType: string,
): Promise<DumpBody> => {
  if (isTextualMediaType(contentType)) {
    const utf8 = await tryDecodeUtf8Stream(openStream());
    if (utf8 !== null) return { encoding: 'utf8', data: utf8 };
  }
  return { encoding: 'base64', data: await encodeBase64Stream(openStream()) };
};

const responseBodyToWire = (body: StoredDumpResponseBody, contentType: string): DumpResponseBody => {
  switch (body.type) {
  case 'stream': return { type: 'stream', events: body.events };
  case 'bytes':  return { type: 'bytes', body: encodeBodyForWire(body.body, contentType) };
  case 'none':   return { type: 'none' };
  }
};

export const upstreamResponseToWire = (
  upstream: StoredDumpUpstreamResponse,
): DumpUpstreamResponse => {
  // The upstream body's content-type comes from the upstream response headers
  // (api-error path); the `stream` branch ignores it.
  return {
    status: upstream.status,
    headers: redactSensitiveHeaders(upstream.headers),
    body: responseBodyToWire(upstream.body, contentTypeOf(upstream.headers)),
  };
};

// Converts stored bytes to the JSON representation served by the control plane.
export const dumpRecordToWire = (record: StoredDumpRecord): DumpRecord => ({
  ...(record.capture === undefined ? {} : {
    capture: {
      ...record.capture,
      exchanges: record.capture.exchanges.map(exchange => ({
        ...exchange,
        request: { ...exchange.request, headers: redactSensitiveHeaders(exchange.request.headers) },
        response: exchange.response === null ? null : {
          ...exchange.response,
          headers: redactSensitiveHeaders(exchange.response.headers),
        },
      })),
    },
  }),
  meta: record.meta,
  request: {
    method: record.request.method,
    path: record.request.path,
    headers: record.request.headers,
    body: encodeBodyForWire(record.request.body, contentTypeOf(record.request.headers)),
  },
  response: {
    status: record.response.status,
    headers: record.response.headers,
    body: responseBodyToWire(record.response.body, contentTypeOf(record.response.headers)),
    ...(record.response.upstream !== undefined ? {
      upstream: upstreamResponseToWire(record.response.upstream),
    } : {}),
  },
});
