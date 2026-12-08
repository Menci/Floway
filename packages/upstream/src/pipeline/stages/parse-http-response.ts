import { parseBufferedHttpBody } from '../../body/http.ts';
import {
  abortedTransportError,
  sseHttpBody,
  type HttpTransportError,
} from '../http.ts';
import { upstreamBaseSpace, type UpstreamServices } from '../space.ts';
import {
  err,
  getHeader,
  ok,
  optional,
  required,
  transformStream,
  type Result,
  type Scope,
  type StageScope,
  type Stream,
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

const readUpstreamBody = async (
  scope: Pick<Scope, 'open' | 'signal'>,
  bodyStream: Stream<Uint8Array, HttpTransportError> | null,
): Promise<Result<Uint8Array | null, HttpTransportError>> => {
  if (bodyStream === null) return ok(null);

  const reader = scope.open(bodyStream);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  for await (const item of reader) {
    if (!item.ok) {
      reader.discard();
      return err(
        scope.signal.aborted
          ? abortedTransportError(scope.signal)
          : item.error,
      );
    }
    const chunk = item.value;
    if (chunk.byteLength === 0) continue;
    totalBytes += chunk.byteLength;
    chunks.push(chunk);
  }

  return ok(concatChunks(chunks, totalBytes));
};

export const parseHttpResponseStage = upstreamBaseSpace.stage.step({
  name: 'upstream:parse-http-response',
  response: {
    needs: { 'http.raw': required },
    consumes: ['http.raw'],
    provides: {
      'http.head': required,
      'http.body': optional,
      'http.error': optional,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { 'http.raw': raw, ...rest } = res;

    if (!raw.ok) {
      return {
        ...rest,
        'http.head': null,
        'http.error': raw.error,
      };
    }

    const { head, body } = raw.value;
    const contentType = getHeader(head.headers, 'content-type') ?? '';

    if (head.status >= 200 && head.status < 300 && isEventStreamMediaType(contentType)) {
      if (body === null) {
        return {
          ...rest,
          'http.head': head,
          'http.body': {
            kind: 'error',
            error: {
              kind: 'transport',
              message: `Upstream returned ${head.status} event-stream with empty body`,
            },
          },
        };
      }

      const sseStream = transformStream<
        Uint8Array,
        HttpTransportError,
        Result<SseReadableFrame, HttpTransportError>,
        StageScope<UpstreamServices>
      >(scope, body, (reader, producer) => (async function* () {
        try {
          if (producer.signal.aborted) {
            yield err(abortedTransportError(producer.signal));
            return;
          }
          for await (const item of decodeSSEFrames(reader)) {
            if (!item.ok) {
              yield err(producer.signal.aborted
                ? abortedTransportError(producer.signal)
                : item.error);
              return;
            }
            yield item;
          }
        } finally {
          reader.discard();
        }
      })());

      return {
        ...rest,
        'http.head': head,
        'http.body': sseHttpBody(sseStream),
      };
    }

    const buffered = await readUpstreamBody(scope, body);
    if (!buffered.ok) {
      return {
        ...rest,
        'http.head': head,
        'http.body': { kind: 'error', error: buffered.error },
      };
    }

    return {
      ...rest,
      'http.head': head,
      'http.body': parseBufferedHttpBody(buffered.value, contentType),
    };
  },
});
