import type { UpstreamModel } from '../../catalog/model.ts';
import {
  abortedTransportError,
  upstreamHttpProtocolError,
  type HttpResponseHead,
  type HttpTransportError,
  type ProtocolError,
} from '../http.ts';
import {
  streamOutcome,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamRequestPayload,
  type UpstreamResult,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '../ops.ts';
import {
  defineUpstreamOpSpace,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '../space.ts';
import {
  err,
  getHeader,
  ok,
  required,
  transformStream,
  type Result,
  type Scope,
  type StageScope,
  type Step,
  type Stream,
} from '@floway-dev/pipeline';
import { isEventStreamMediaType } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const NON_SSE_SNIPPET_MAX_BYTES = 16 * 1024;
const NON_SSE_SNIPPET_CHARS = 1024;

export type UpstreamStreamDecoder<TEvent> = (
  bytes: AsyncIterable<Result<Uint8Array, HttpTransportError>>,
  signal: AbortSignal,
) => AsyncIterable<Result<TEvent, UpstreamStreamError>>;

export interface UpstreamParseContext<Op extends UpstreamOp> {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly head: HttpResponseHead;
}

export type UpstreamContextStreamDecoder<Op extends UpstreamOp> = (
  bytes: AsyncIterable<Result<Uint8Array, HttpTransportError>>,
  signal: AbortSignal,
  context: UpstreamParseContext<Op>,
) => AsyncIterable<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>;

export interface ParseStreamResponseSpec<Op extends UpstreamOp> {
  readonly mode: 'stream';
  readonly decode: UpstreamContextStreamDecoder<Op>;
  readonly allowMissingEventStreamContentType?: boolean;
}

export interface ParseJsonResponseSpec<Op extends UpstreamOp> {
  readonly mode: 'json';
  readonly transform?: (
    parsed: unknown,
    head: HttpResponseHead,
    context: UpstreamParseContext<Op>,
  ) => Result<UpstreamResult<Op>, ProtocolError>;
}

export interface ParseBytesResponseSpec {
  readonly mode: 'bytes';
}

export interface ParseStreamOrJsonResponseSpec<Op extends UpstreamOp> {
  readonly mode: 'stream-or-json';
  readonly decode: UpstreamContextStreamDecoder<Op>;
  readonly transform?: (
    parsed: unknown,
    head: HttpResponseHead,
    context: UpstreamParseContext<Op>,
  ) => Result<UpstreamResult<Op>, ProtocolError>;
}

export interface ParseStreamOrBytesResponseSpec<Op extends UpstreamOp> {
  readonly mode: 'stream-or-bytes';
  readonly decode: UpstreamContextStreamDecoder<Op>;
}

type StreamOrBytesResultSpec<Op extends UpstreamOp> =
  [Uint8Array] extends [UpstreamResult<Op>] ? ParseStreamOrBytesResponseSpec<Op> : never;

export type ParseResponseSpec<Op extends UpstreamOp> =
  | ([UpstreamStreamEvent<Op>] extends [never] ? never : ParseStreamResponseSpec<Op>)
  | ParseJsonResponseSpec<Op>
  | ([Uint8Array] extends [UpstreamResult<Op>] ? ParseBytesResponseSpec : never)
  | ([UpstreamStreamEvent<Op>] extends [never] ? never : ParseStreamOrJsonResponseSpec<Op>)
  | ([UpstreamStreamEvent<Op>] extends [never] ? never : StreamOrBytesResultSpec<Op>);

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

// Reads at most NON_SSE_SNIPPET_MAX_BYTES for error diagnostics and discards
// the remainder cleanly so a large non-SSE response never blocks diagnostics
// or collapses to `<unreadable>`.
const readBodySnippet = async (
  scope: Pick<Scope, 'open'>,
  bodyStream: Stream<Uint8Array, HttpTransportError> | null,
): Promise<string> => {
  if (bodyStream === null) return '<empty>';

  const reader = scope.open(bodyStream);
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncatedByBytes = false;

  for await (const item of reader) {
    if (!item.ok) {
      reader.discard();
      return '<unreadable>';
    }
    const chunk = item.value;
    if (chunk.byteLength === 0) continue;
    if (totalBytes + chunk.byteLength > NON_SSE_SNIPPET_MAX_BYTES) {
      const remaining = NON_SSE_SNIPPET_MAX_BYTES - totalBytes;
      if (remaining > 0) {
        chunks.push(chunk.subarray(0, remaining));
        totalBytes += remaining;
      }
      truncatedByBytes = true;
      reader.discard();
      break;
    }
    chunks.push(chunk);
    totalBytes += chunk.byteLength;
  }

  if (totalBytes === 0) return '<empty>';
  const text = textDecoder.decode(concatChunks(chunks, totalBytes));
  if (text.length > NON_SSE_SNIPPET_CHARS) {
    return `${text.slice(0, NON_SSE_SNIPPET_CHARS)}...[truncated]`;
  }
  return truncatedByBytes ? `${text}...[truncated]` : text;
};

const parseStream = <TEvent>(
  scope: StageScope<any>,
  bodyStream: Stream<Uint8Array, HttpTransportError>,
  decoder: UpstreamStreamDecoder<TEvent>,
): Stream<TEvent, UpstreamStreamError> =>
  transformStream(scope, bodyStream, (reader, producer) => (async function* () {
    try {
      for await (const item of decoder(reader, producer.signal)) {
        yield item;
        if (!item.ok) return;
      }
    } finally {
      reader.discard();
    }
  })());

const upstreamSynthesisError = (message: string): ProtocolError => ({
  source: 'upstream',
  status: 502,
  body: textEncoder.encode(message),
});

const transportFailureError = (error: HttpTransportError): ProtocolError => {
  if (error.kind === 'aborted') {
    const message = error.reason instanceof Error
      ? error.reason.message
      : 'Upstream request aborted';
    return upstreamSynthesisError(message);
  }
  return upstreamSynthesisError(error.message);
};

const responseContentType = (head: HttpResponseHead): string =>
  getHeader(head.headers, 'content-type') ?? '';

export const createParseResponseStage = <Op extends UpstreamOp>(
  op: Op,
  spec: ParseResponseSpec<Op>,
  name = `upstream:${op}:parse-response`,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = defineUpstreamOpSpace<Op>();

  return space.stage.step({
    name,
    request: {
      needs: {
        upstream: required,
        model: required,
        payload: required,
      },
    },
    response: {
      needs: { 'http.result': required },
      consumes: ['http.result'],
      provides: {
        http: required,
        outcome: required,
      },
    },
    execute: async (facts, scope) => {
      const answer = await scope.next(facts);
      const { 'http.result': httpResult, ...rest } = answer;

      const finish = (http: HttpResponseHead | null, outcome: UpstreamOutcome<Op>) => ({
        ...rest,
        http,
        outcome,
      });

      if (!httpResult.ok) {
        return finish(null, {
          kind: 'error',
          error: transportFailureError(httpResult.error),
        } as UpstreamOutcome<Op>);
      }

      const { head, body } = httpResult.value;

      if (head.status < 200 || head.status >= 300) {
        const bodyResult = await readUpstreamBody(scope, body);
        if (!bodyResult.ok) {
          return finish(head, {
            kind: 'error',
            error: transportFailureError(bodyResult.error),
          } as UpstreamOutcome<Op>);
        }
        return finish(head, {
          kind: 'error',
          error: upstreamHttpProtocolError(head, bodyResult.value),
        } as UpstreamOutcome<Op>);
      }

      const context: UpstreamParseContext<Op> = {
        upstream: facts.upstream,
        model: facts.model,
        payload: facts.payload,
        head,
      };
      const contentType = responseContentType(head);

      const parseJsonResult = async (
        transform?: (
          parsed: unknown,
          responseHead: HttpResponseHead,
          parseContext: UpstreamParseContext<Op>,
        ) => Result<UpstreamResult<Op>, ProtocolError>,
      ) => {
        const bodyResult = await readUpstreamBody(scope, body);
        if (!bodyResult.ok) {
          return finish(head, {
            kind: 'error',
            error: transportFailureError(bodyResult.error),
          } as UpstreamOutcome<Op>);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(textDecoder.decode(bodyResult.value ?? new Uint8Array(0))) as unknown;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return finish(head, {
            kind: 'error',
            error: upstreamSynthesisError(`Upstream returned invalid JSON (${head.status}): ${message}`),
          } as UpstreamOutcome<Op>);
        }
        if (transform !== undefined) {
          const transformed = transform(parsed, head, context);
          if (!transformed.ok) {
            return finish(head, {
              kind: 'error',
              error: transformed.error,
            } as UpstreamOutcome<Op>);
          }
          return finish(head, {
            kind: 'result',
            value: transformed.value,
          } as UpstreamOutcome<Op>);
        }
        return finish(head, {
          kind: 'result',
          value: parsed as UpstreamResult<Op>,
        } as UpstreamOutcome<Op>);
      };

      const parseBytesResult = async () => {
        const bodyResult = await readUpstreamBody(scope, body);
        if (!bodyResult.ok) {
          return finish(head, {
            kind: 'error',
            error: transportFailureError(bodyResult.error),
          } as UpstreamOutcome<Op>);
        }
        return finish(head, {
          kind: 'result',
          value: (bodyResult.value ?? new Uint8Array(0)) as UpstreamResult<Op>,
        } as UpstreamOutcome<Op>);
      };

      if (spec.mode === 'stream') {
        const allowMissing = spec.allowMissingEventStreamContentType === true;
        if (body === null || (!allowMissing && !isEventStreamMediaType(contentType))) {
          const snippet = await readBodySnippet(scope, body);
          return finish(head, {
            kind: 'error',
            error: upstreamSynthesisError(
              `Upstream returned ${head.status} with content-type "${contentType || 'unknown'}" instead of text/event-stream. Body: ${snippet}`,
            ),
          } as UpstreamOutcome<Op>);
        }
        const stream = parseStream(scope, body, (bytes, signal) => spec.decode(bytes, signal, context));
        return finish(head, streamOutcome(stream) as UpstreamOutcome<Op>);
      }

      if (spec.mode === 'json') {
        return await parseJsonResult(spec.transform);
      }

      if (spec.mode === 'bytes') {
        return await parseBytesResult();
      }

      if (spec.mode === 'stream-or-json') {
        if (isEventStreamMediaType(contentType)) {
          if (body === null) {
            return finish(head, {
              kind: 'error',
              error: upstreamSynthesisError(`Upstream returned ${head.status} event-stream with empty body`),
            } as UpstreamOutcome<Op>);
          }
          const stream = parseStream(scope, body, (bytes, signal) => spec.decode(bytes, signal, context));
          return finish(head, streamOutcome(stream) as UpstreamOutcome<Op>);
        }
        return await parseJsonResult(spec.transform);
      }

      if (isEventStreamMediaType(contentType)) {
        if (body === null) {
          return finish(head, {
            kind: 'error',
            error: upstreamSynthesisError(`Upstream returned ${head.status} event-stream with empty body`),
          } as UpstreamOutcome<Op>);
        }
        const stream = parseStream(scope, body, (bytes, signal) => spec.decode(bytes, signal, context));
        return finish(head, streamOutcome(stream) as UpstreamOutcome<Op>);
      }
      return await parseBytesResult();
    },
  });
};
