import {
  defineUpstreamOpFacts,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  upstreamBaseFacts,
  upstreamHttpProtocolError,
  type HttpResponseFact,
  type HttpTransportError,
  type InboundHeaderMatcher,
  type ProtocolError,
  type UpstreamBaseRequestFacts,
  type UpstreamBaseResponseFacts,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamPipeline,
  type UpstreamPipelineEntryFacts,
  type UpstreamRequestFacts,
  type UpstreamRequestPayload,
  type UpstreamResponseFacts,
  type UpstreamResult,
  type UpstreamServices,
  type UpstreamSnapshot,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from './facts.ts';
import {
  DEFAULT_MAX_UPSTREAM_BODY_BYTES,
  httpTerminal,
  parseStream,
  readUpstreamBody,
  type UpstreamBodyReadError,
} from './http-terminal.ts';
import type { UpstreamModel } from '../model.ts';
import {
  filterHeaders,
  getHeader,
  optional,
  required,
  unwrapSecret,
  type HttpHeaders,
  type Result,
  type Stage,
  type WorkerScope,
} from '@floway-dev/pipeline';
import { isEventStreamMediaType } from '@floway-dev/protocols/common';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const NON_SSE_SNIPPET_MAX_BYTES = 16 * 1024;
const NON_SSE_SNIPPET_CHARS = 1024;

export const createHeaderFilterStage = (
  allowlist: readonly InboundHeaderMatcher[],
  name = 'upstream:filter-headers',
): Stage<UpstreamBaseRequestFacts, UpstreamBaseResponseFacts, UpstreamServices, 'through'> => {
  const exactNames = new Set<string>();
  const patterns: RegExp[] = [];
  for (const matcher of allowlist) {
    if (typeof matcher === 'string') exactNames.add(matcher.toLowerCase());
    else patterns.push(matcher);
  }

  return upstreamBaseFacts.defineStage({
    name,
    through: {
      request: {
        needs: { 'http.headers': required },
        provides: { 'http.headers': required },
      },
    },
    execute: async (facts, scope) => {
      const filtered = filterHeaders(facts['http.headers'], headerName => {
        const lower = headerName.toLowerCase();
        if (exactNames.has(lower)) return true;
        for (const pattern of patterns) {
          pattern.lastIndex = 0;
          if (pattern.test(lower)) return true;
        }
        return false;
      });
      return await scope.next({
        ...facts,
        'http.headers': filtered,
      });
    },
  });
};

export interface UpstreamParseContext<Op extends UpstreamOp> {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly head: HttpResponseFact;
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
  readonly maxErrorBodyBytes?: number;
}

export interface ParseJsonResponseSpec<Op extends UpstreamOp> {
  readonly mode: 'json';
  readonly maxBodyBytes?: number;
  readonly maxErrorBodyBytes?: number;
  readonly transform?: (
    parsed: unknown,
    head: HttpResponseFact,
    context: UpstreamParseContext<Op>,
  ) => Result<UpstreamResult<Op>, ProtocolError>;
}

export interface ParseBytesResponseSpec {
  readonly mode: 'bytes';
  readonly maxBodyBytes?: number;
  readonly maxErrorBodyBytes?: number;
}

export interface ParseStreamOrJsonResponseSpec<Op extends UpstreamOp> {
  readonly mode: 'stream-or-json';
  readonly decode: UpstreamContextStreamDecoder<Op>;
  readonly maxBodyBytes?: number;
  readonly maxErrorBodyBytes?: number;
  readonly transform?: (
    parsed: unknown,
    head: HttpResponseFact,
    context: UpstreamParseContext<Op>,
  ) => Result<UpstreamResult<Op>, ProtocolError>;
}

export interface ParseStreamOrBytesResponseSpec<Op extends UpstreamOp> {
  readonly mode: 'stream-or-bytes';
  readonly decode: UpstreamContextStreamDecoder<Op>;
  readonly maxBodyBytes?: number;
  readonly maxErrorBodyBytes?: number;
}

type StreamOrBytesResultSpec<Op extends UpstreamOp> =
  [Uint8Array] extends [UpstreamResult<Op>] ? ParseStreamOrBytesResponseSpec<Op> : never;

export type ParseResponseSpec<Op extends UpstreamOp> =
  | ([UpstreamStreamEvent<Op>] extends [never] ? never : ParseStreamResponseSpec<Op>)
  | ParseJsonResponseSpec<Op>
  | ([Uint8Array] extends [UpstreamResult<Op>] ? ParseBytesResponseSpec : never)
  | ([UpstreamStreamEvent<Op>] extends [never] ? never : ParseStreamOrJsonResponseSpec<Op>)
  | ([UpstreamStreamEvent<Op>] extends [never] ? never : StreamOrBytesResultSpec<Op>);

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

const bodyReadFailureError = (error: UpstreamBodyReadError): ProtocolError => {
  if (error.kind === 'overflow') {
    return upstreamSynthesisError(`Upstream response body exceeded ${error.maxBytes} bytes`);
  }
  return transportFailureError(error);
};

const formatBodySnippet = (bytes: Uint8Array | null): string => {
  if (bytes === null || bytes.byteLength === 0) return '<empty>';
  const text = textDecoder.decode(bytes);
  return text.length > NON_SSE_SNIPPET_CHARS
    ? `${text.slice(0, NON_SSE_SNIPPET_CHARS)}...[truncated]`
    : text;
};

const responseContentType = (head: HttpResponseFact): string => {
  const header = getHeader(head.headers, 'content-type');
  return header === undefined ? '' : unwrapSecret(header);
};

export const createParseResponseStage = <Op extends UpstreamOp>(
  op: Op,
  spec: ParseResponseSpec<Op>,
  name = `upstream:${op}:parse-response`,
): Stage<UpstreamRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'> => {
  const space = defineUpstreamOpFacts<Op>();

  return space.defineStage({
    name,
    through: {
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
    },
    execute: async (facts, scope) => {
      const answer = await scope.next(facts);
      const { 'http.result': httpResult, ...rest } = answer;

      const finish = (http: HttpResponseFact | null, outcome: UpstreamOutcome<Op>) => ({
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
      const maxErrorBodyBytes = spec.maxErrorBodyBytes ?? DEFAULT_MAX_UPSTREAM_BODY_BYTES;

      if (head.status < 200 || head.status >= 300) {
        const bodyResult = await readUpstreamBody(scope, body, maxErrorBodyBytes);
        if (!bodyResult.ok) {
          return finish(head, {
            kind: 'error',
            error: bodyReadFailureError(bodyResult.error),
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
        maxBodyBytes: number,
        transform?: (
          parsed: unknown,
          responseHead: HttpResponseFact,
          parseContext: UpstreamParseContext<Op>,
        ) => Result<UpstreamResult<Op>, ProtocolError>,
      ) => {
        const bodyResult = await readUpstreamBody(scope, body, maxBodyBytes);
        if (!bodyResult.ok) {
          return finish(head, {
            kind: 'error',
            error: bodyReadFailureError(bodyResult.error),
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

      const parseBytesResult = async (maxBodyBytes: number) => {
        const bodyResult = await readUpstreamBody(scope, body, maxBodyBytes);
        if (!bodyResult.ok) {
          return finish(head, {
            kind: 'error',
            error: bodyReadFailureError(bodyResult.error),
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
          const snippetResult = await readUpstreamBody(
            scope,
            body,
            Math.min(maxErrorBodyBytes, NON_SSE_SNIPPET_MAX_BYTES),
          );
          const snippet = snippetResult.ok ? formatBodySnippet(snippetResult.value) : '<unreadable>';
          return finish(head, {
            kind: 'error',
            error: upstreamSynthesisError(
              `Upstream returned ${head.status} with content-type "${contentType || 'unknown'}" instead of text/event-stream. Body: ${snippet}`,
            ),
          } as UpstreamOutcome<Op>);
        }
        const stream = parseStream(scope, body, (bytes, signal) => spec.decode(bytes, signal, context));
        return finish(head, {
          kind: 'stream',
          stream,
        } as UpstreamOutcome<Op>);
      }

      if (spec.mode === 'json') {
        return await parseJsonResult(spec.maxBodyBytes ?? DEFAULT_MAX_UPSTREAM_BODY_BYTES, spec.transform);
      }

      if (spec.mode === 'bytes') {
        return await parseBytesResult(spec.maxBodyBytes ?? DEFAULT_MAX_UPSTREAM_BODY_BYTES);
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
          return finish(head, {
            kind: 'stream',
            stream,
          } as UpstreamOutcome<Op>);
        }
        return await parseJsonResult(spec.maxBodyBytes ?? DEFAULT_MAX_UPSTREAM_BODY_BYTES, spec.transform);
      }

      if (isEventStreamMediaType(contentType)) {
        if (body === null) {
          return finish(head, {
            kind: 'error',
            error: upstreamSynthesisError(`Upstream returned ${head.status} event-stream with empty body`),
          } as UpstreamOutcome<Op>);
        }
        const stream = parseStream(scope, body, (bytes, signal) => spec.decode(bytes, signal, context));
        return finish(head, {
          kind: 'stream',
          stream,
        } as UpstreamOutcome<Op>);
      }
      return await parseBytesResult(spec.maxBodyBytes ?? DEFAULT_MAX_UPSTREAM_BODY_BYTES);
    },
  });
};

export type NonBillableUpstreamOp =
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContentCountTokens'
  | 'alphaSearch';

export const NON_BILLABLE_UPSTREAM_OPS: ReadonlySet<UpstreamOp> = new Set<NonBillableUpstreamOp>([
  'anthropicMessagesCountTokens',
  'geminiGenerateContentCountTokens',
  'alphaSearch',
]);

export type PreparedUpstreamHttpRequest<Op extends UpstreamOp = UpstreamOp> = {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array | null;
} & (Op extends NonBillableUpstreamOp
  ? { readonly usageModelKey?: never }
  : {
      // Dispatched model key when it differs from `model.upstreamModelId` on a
      // billable operation. Emitted as `usageModelKey` only on non-error outcomes.
      readonly usageModelKey?: string;
    });

export type PrepareUpstreamRequestResult<Op extends UpstreamOp = UpstreamOp> =
  | Result<PreparedUpstreamHttpRequest<Op>, ProtocolError>
  | PreparedUpstreamHttpRequest<Op>;

export interface UpstreamPrepareScope<S extends UpstreamServices = UpstreamServices> extends WorkerScope<S> {
  readonly signal: AbortSignal;
  readonly detach: (worker: (scope: WorkerScope<S>) => void | Promise<void>) => void;
}

export interface ComposeUpstreamPipelineOptions<
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
> {
  readonly op: Op;
  readonly name?: string;
  readonly headerAllowlist?: readonly InboundHeaderMatcher[];
  readonly before?: readonly Stage<UpstreamRequestFacts<Op>, UpstreamResponseFacts<Op>, S, 'through'>[];
  readonly prepare: (
    facts: UpstreamPipelineEntryFacts<Op>,
    scope: UpstreamPrepareScope<S>,
  ) => PrepareUpstreamRequestResult<Op> | Promise<PrepareUpstreamRequestResult<Op>>;
  readonly response: ParseResponseSpec<Op>;
  readonly terminal?: Stage<UpstreamBaseRequestFacts, UpstreamBaseResponseFacts, S, 'terminal'>;
}

const isPreparedResult = <Op extends UpstreamOp>(
  value: PrepareUpstreamRequestResult<Op>,
): value is Result<PreparedUpstreamHttpRequest<Op>, ProtocolError> =>
  'ok' in value && typeof value.ok === 'boolean';

export const composeUpstreamPipeline = <
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
>(
  options: ComposeUpstreamPipelineOptions<Op, S>,
): UpstreamPipeline<Op, S> => {
  const space = defineUpstreamOpFacts<Op, S>();
  const prefix = options.name ?? `upstream:${options.op}`;
  const isBillable = !NON_BILLABLE_UPSTREAM_OPS.has(options.op);

  const prepareStage = space.defineStage({
    name: `${prefix}:prepare`,
    through: {
      request: {
        needs: UPSTREAM_PIPELINE_ENTRY,
        provides: {
          'http.url': required,
          'http.method': required,
          'http.headers': required,
          'http.body': required,
        },
      },
      response: {
        needs: {
          http: required,
          outcome: required,
        },
        provides: {
          usageModelKey: optional,
        },
      },
    },
    return: {
      http: required,
      outcome: required,
    },
    execute: async (facts, scope) => {
      const preparedOrResult = await options.prepare(facts, scope);
      let prepared: PreparedUpstreamHttpRequest<Op>;
      if (isPreparedResult(preparedOrResult)) {
        if (!preparedOrResult.ok) {
          return {
            http: null,
            outcome: {
              kind: 'error',
              error: preparedOrResult.error,
            } as UpstreamOutcome<Op>,
          };
        }
        prepared = preparedOrResult.value;
      } else {
        prepared = preparedOrResult;
      }

      const answer = await scope.next({
        ...facts,
        'http.url': prepared.url,
        'http.method': prepared.method,
        'http.headers': prepared.headers,
        'http.body': prepared.body,
      });

      const dispatchedModelKey: string | undefined = prepared.usageModelKey;
      if (
        isBillable
        && dispatchedModelKey !== undefined
        && dispatchedModelKey !== facts.model.upstreamModelId
        && answer.outcome.kind !== 'error'
      ) {
        return {
          ...answer,
          usageModelKey: dispatchedModelKey,
        };
      }
      return answer;
    },
  });

  const stages: Stage<UpstreamRequestFacts<Op>, UpstreamResponseFacts<Op>, S, 'through'>[] = [];
  if (options.headerAllowlist !== undefined) {
    stages.push(createHeaderFilterStage(options.headerAllowlist, `${prefix}:filter-headers`));
  }
  if (options.before !== undefined) {
    stages.push(...options.before);
  }
  stages.push(
    prepareStage,
    createParseResponseStage(options.op, options.response, `${prefix}:parse-response`),
  );

  return space.compose({
    entry: UPSTREAM_PIPELINE_ENTRY,
    exit: UPSTREAM_PIPELINE_EXIT,
    stages,
    ending: options.terminal ?? httpTerminal,
  });
};
