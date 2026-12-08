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
  UPSTREAM_OP_SCALAR_FORMAT,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamRequestPayload,
  type UpstreamResult,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '../ops.ts';
import {
  upstreamOpSpaces,
  type UpstreamOpSpace,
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

type ScalarOnlyUpstreamOp = {
  [Op in UpstreamOp]: [UpstreamStreamEvent<Op>] extends [never] ? Op : never;
}[UpstreamOp];

export type ParseResponseOptions<Op extends UpstreamOp> = {
  readonly name?: string;
} & ([UpstreamStreamEvent<Op>] extends [never]
  ? { readonly decode?: never }
  : { readonly decode: UpstreamContextStreamDecoder<Op> });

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

export function createParseResponseStage<Op extends ScalarOnlyUpstreamOp>(
  op: Op,
  options?: { readonly name?: string },
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
export function createParseResponseStage<Op extends UpstreamOp>(
  op: Op,
  options: ParseResponseOptions<Op>,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
export function createParseResponseStage<Op extends UpstreamOp>(
  op: Op,
  options?: { readonly name?: string; readonly decode?: UpstreamContextStreamDecoder<Op> },
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  const scalarFormat = UPSTREAM_OP_SCALAR_FORMAT[op];
  const decode = options?.decode;
  const name = options?.name ?? `upstream:${op}:parse-response`;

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
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'http.result': httpResult, ...rest } = res;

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

      const contentType = responseContentType(head);

      if (decode !== undefined && isEventStreamMediaType(contentType)) {
        if (body === null) {
          return finish(head, {
            kind: 'error',
            error: upstreamSynthesisError(`Upstream returned ${head.status} event-stream with empty body`),
          } as UpstreamOutcome<Op>);
        }
        const context: UpstreamParseContext<Op> = {
          upstream: req.upstream,
          model: req.model,
          payload: req.payload,
          head,
        };
        const stream = parseStream(scope, body, (bytes, signal) => decode(bytes, signal, context));
        return finish(head, streamOutcome(stream) as UpstreamOutcome<Op>);
      }

      if (scalarFormat === null) {
        const snippet = await readBodySnippet(scope, body);
        return finish(head, {
          kind: 'error',
          error: upstreamSynthesisError(
            `Upstream returned ${head.status} with content-type "${contentType || 'unknown'}" instead of text/event-stream. Body: ${snippet}`,
          ),
        } as UpstreamOutcome<Op>);
      }

      const bodyResult = await readUpstreamBody(scope, body);
      if (!bodyResult.ok) {
        return finish(head, {
          kind: 'error',
          error: transportFailureError(bodyResult.error),
        } as UpstreamOutcome<Op>);
      }

      if (scalarFormat === 'bytes') {
        return finish(head, {
          kind: 'result',
          value: (bodyResult.value ?? new Uint8Array(0)) as UpstreamResult<Op>,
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
      return finish(head, {
        kind: 'result',
        value: parsed as UpstreamResult<Op>,
      } as UpstreamOutcome<Op>);
    },
  });
}
