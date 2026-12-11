import { parseBufferedHttpBody } from '../../http/body.ts';
import type { HttpTransportFailure } from '../../http/types.ts';
import {
  sseHttpBody,
  type OutboundHttpFramedResponse,
  type OutboundHttpRawResponse,
} from '../http.ts';
import {
  carryResources,
  defineStep,
  err,
  getHeader,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import {
  decodeSSEFrames,
  isEventStreamMediaType,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';

const concatChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
  if (totalBytes === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

// Pure HTTP framing step: selects SSE or buffered decoding strictly from the
// HTTP response (`status` + `content-type`) and emits a single sum key
// `'outbound.http.framed'` where non-2xx SSE is statically unrepresentable.
// Vendor header quirks (such as missing SSE `content-type`) compose as
// upstream-owned steps between `send-http` and `read-http-response`.
export const readHttpResponseStage = defineStep({
  name: 'upstream:read-http-response',
  response: {
    needs: {
      'outbound.http.raw': required<Result<OutboundHttpRawResponse, HttpTransportFailure>>(),
    },
    consumes: ['outbound.http.raw'],
    provides: {
      'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { 'outbound.http.raw': raw, ...rest } = res;

    if (!raw.ok) {
      return {
        ...rest,
        'outbound.http.framed': err(raw.error),
      };
    }

    const { head, body } = raw.value;
    const contentType = getHeader(head.headers, 'content-type') ?? null;
    const is2xx = head.status >= 200 && head.status < 300;
    const isEventStream = is2xx && isEventStreamMediaType(contentType ?? '');

    if (body === null) {
      return {
        ...rest,
        'outbound.http.framed': ok(
          is2xx
            ? { kind: 'ok', head, body: { kind: 'none' } }
            : { kind: 'error-body', head, body: { kind: 'none' } },
        ),
      };
    }

    if (isEventStream) {
      const stream = transformStream<
        Uint8Array,
        HttpTransportFailure,
        Result<SseReadableFrame, HttpTransportFailure>
      >(scope, body, reader => decodeSSEFrames(reader));

      return {
        ...rest,
        'outbound.http.framed': carryResources(
          ok({ kind: 'ok', head, body: sseHttpBody(stream) }),
          stream,
        ),
      };
    }

    const reader = scope.open(body);
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of reader) {
        if (!chunk.ok) {
          return {
            ...rest,
            'outbound.http.framed': ok({ kind: 'body-error', head, error: chunk.error }),
          };
        }
        if (chunk.value.byteLength > 0) {
          chunks.push(chunk.value);
          totalBytes += chunk.value.byteLength;
        }
      }
    } finally {
      reader.discard();
    }

    const buffered = parseBufferedHttpBody(concatChunks(chunks, totalBytes), contentType);
    return {
      ...rest,
      'outbound.http.framed': ok(
        is2xx
          ? { kind: 'ok', head, body: buffered }
          : { kind: 'error-body', head, body: buffered },
      ),
    };
  },
});
