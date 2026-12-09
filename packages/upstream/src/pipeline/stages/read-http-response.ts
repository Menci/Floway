import { parseBufferedHttpBody } from '../../http/body.ts';
import type { HttpTransportFailure } from '../../http/types.ts';
import { sseHttpBody } from '../http.ts';
import {
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '../space.ts';
import {
  carryResources,
  err,
  getHeader,
  ok,
  optional,
  required,
  transformStream,
  type Result,
  type Step,
} from '@floway-dev/pipeline';
import {
  decodeSSEFrames,
  isEventStreamMediaType,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';

export interface ReadHttpResponseStageOptions {
  readonly name?: string;
}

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

// Pure HTTP framing step: decides SSE vs buffered strictly from the HTTP
// response itself (`status` + `content-type`), never from request fields or op
// `expectsStream`/`mode` flags. Vendor header quirks (such as missing SSE
// `content-type`) compose as upstream-owned steps between `send-http` and
// `read-http-response`, never as a shared `normalizeHead` callback.
export const createReadHttpResponseStage = (
  options?: ReadHttpResponseStageOptions,
): Step<UpstreamBaseRequest, UpstreamBaseResponse, UpstreamServices> =>
  upstreamBaseSpace.stage.step({
    name: options?.name ?? 'upstream:read-http-response',
    response: {
      needs: {
        'outbound.http.raw': required,
      },
      consumes: ['outbound.http.raw'],
      provides: {
        'outbound.http.head': required,
        'outbound.http.body': optional,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'outbound.http.raw': raw, ...rest } = res;

      if (!raw.ok) {
        return {
          ...rest,
          'outbound.http.head': err(raw.error),
        };
      }

      const { head, body } = raw.value;
      const contentType = getHeader(head.headers, 'content-type') ?? null;
      const is2xx = head.status >= 200 && head.status < 300;
      const isEventStream = is2xx && isEventStreamMediaType(contentType ?? '');

      if (body === null) {
        return {
          ...rest,
          'outbound.http.head': ok(head),
          'outbound.http.body': ok({ kind: 'none' }),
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
          'outbound.http.head': ok(head),
          'outbound.http.body': carryResources(ok(sseHttpBody(stream)), stream),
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
              'outbound.http.head': ok(head),
              'outbound.http.body': err(chunk.error),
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

      return {
        ...rest,
        'outbound.http.head': ok(head),
        'outbound.http.body': ok(parseBufferedHttpBody(concatChunks(chunks, totalBytes), contentType)),
      };
    },
  });
