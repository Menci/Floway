import { parseBufferedHttpBody } from '../../http/body.ts';
import type { HttpResponseHead, HttpTransportFailure } from '../../http/types.ts';
import type {
  OutboundHttpFramedResponse,
  OutboundHttpRawResponse,
} from '../http.ts';
import {
  carryResources,
  createStream,
  defineStep,
  err,
  getHeader,
  ok,
  required,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  decodeSSEFrames,
  isEventStreamMediaType,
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

const bufferHttpBody = async (
  scope: StageScope,
  head: HttpResponseHead,
  body: Stream<Uint8Array, HttpTransportFailure>,
  contentType: string | null,
  is2xx: boolean,
): Promise<Result<OutboundHttpFramedResponse, HttpTransportFailure>> => {
  const reader = scope.open(body);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for await (const chunk of reader) {
      if (!chunk.ok) {
        return ok({ kind: 'body-error', head, error: chunk.error });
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
  return ok(
    is2xx
      ? { kind: 'ok', head, body: buffered }
      : { kind: 'error-body', head, body: buffered },
  );
};

type NonSse2xxBodyHandler = (
  scope: StageScope,
  head: HttpResponseHead,
  body: Stream<Uint8Array, HttpTransportFailure>,
  contentType: string | null,
) => Promise<Result<OutboundHttpFramedResponse, HttpTransportFailure>> | Result<OutboundHttpFramedResponse, HttpTransportFailure>;

// Pure HTTP framing steps: both emit `'outbound.http.framed'` where non-2xx
// streaming is statically unrepresentable, and both decode 2xx
// `text/event-stream` responses as SSE. `readHttpResponseStage` buffers other
// 2xx bodies, while `readBytesStreamHttpResponseStage` forwards them as
// `bytes-stream` chunks. Vendor header quirks (such as missing SSE
// `content-type`) compose between `send-http` and these stages.
const defineReadHttpResponseStage = (
  name: string,
  onNonSse2xxBody: NonSse2xxBodyHandler,
) =>
  defineStep({
    name,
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
        const stream = createStream(
          scope,
          producer => decodeSSEFrames(producer.open(body)),
          { moveResources: [body] },
        );

        return {
          ...rest,
          'outbound.http.framed': carryResources(
            ok({ kind: 'ok', head, body: { kind: 'sse', stream } }),
            stream,
          ),
        };
      }

      if (is2xx) {
        return {
          ...rest,
          'outbound.http.framed': await onNonSse2xxBody(scope, head, body, contentType),
        };
      }

      return {
        ...rest,
        'outbound.http.framed': await bufferHttpBody(scope, head, body, contentType, false),
      };
    },
  });

export const readHttpResponseStage = defineReadHttpResponseStage(
  'upstream:read-http-response',
  (scope, head, body, contentType) => bufferHttpBody(scope, head, body, contentType, true),
);

export const readBytesStreamHttpResponseStage = defineReadHttpResponseStage(
  'upstream:read-bytes-stream-http-response',
  (_scope, head, body) => carryResources(
    ok({ kind: 'ok', head, body: { kind: 'bytes-stream', stream: body } }),
    body,
  ),
);
