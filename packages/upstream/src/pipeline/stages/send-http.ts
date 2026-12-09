import {
  parseBufferedHttpBody,
  parseJsonScalarBody,
  readDiagnosticSnippet,
  readResponseBytes,
} from '../../http/body.ts';
import { sendRawHttp } from '../../http/send.ts';
import {
  abortedStreamTransportError,
  UpstreamContractError,
  upstreamOk,
  type HttpResponseHead,
  type StreamTransportError,
} from '../../http/types.ts';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamOp,
  type UpstreamProtocolResponse,
  type UpstreamRequestPayload,
  type UpstreamResult,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '../ops.ts';
import type {
  UpstreamOpBaseRequest,
  UpstreamResponse,
  UpstreamServices,
} from '../space.ts';
import { isAbortError } from '@floway-dev/http';
import {
  createStream,
  defineSpace,
  err,
  getHeader,
  ok,
  required,
  type Result,
  type Stream,
  type Tail,
} from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import {
  decodeSSEFrames,
  isEventStreamMediaType,
  type SseReadableFrame,
} from '@floway-dev/protocols/common';
import { decodeGeminiGenerateContentStream } from '@floway-dev/protocols/gemini-generate-content';
import { decodeOpenAIAudioTranscriptionsStream } from '@floway-dev/protocols/openai-audio';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import {
  decodeOpenAICompletionsStream,
  type OpenAICompletionsResult,
} from '@floway-dev/protocols/openai-completions';
import { decodeOpenAIImagesStream } from '@floway-dev/protocols/openai-images';
import {
  decodeOpenAIResponsesStream,
  type OpenAIResponsesCompactionResultEx,
} from '@floway-dev/protocols/openai-responses';

export interface DecodeProtocolStreamContext<Op extends UpstreamOp> {
  readonly req: Pick<UpstreamOpBaseRequest<Op>, 'upstream' | 'model' | 'payload'>;
  readonly head: HttpResponseHead;
  readonly signal: AbortSignal;
}

export interface DecodeProtocolScalarContext<Op extends UpstreamOp> {
  readonly req: Pick<UpstreamOpBaseRequest<Op>, 'upstream' | 'model' | 'payload'>;
  readonly head: HttpResponseHead;
}

export type DecodeProtocolStreamFn<Op extends UpstreamOp> = (
  frames: AsyncIterable<Result<SseReadableFrame, StreamTransportError>>,
  context: DecodeProtocolStreamContext<Op>,
) => AsyncIterable<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>;

export type DecodeProtocolScalarFn<Op extends UpstreamOp> = (
  bytes: Uint8Array,
  context: DecodeProtocolScalarContext<Op>,
) => UpstreamResult<Op>;

export type SendHttpStageOptions<Op extends UpstreamOp> = {
  readonly name?: string;
  readonly normalizeHead?: (head: HttpResponseHead) => HttpResponseHead;
} & ([UpstreamStreamEvent<Op>] extends [never]
  ? { readonly stream?: never }
  : { readonly stream?: DecodeProtocolStreamFn<Op> })
  & ([UpstreamResult<Op>] extends [never]
    ? { readonly scalar?: never }
    : { readonly scalar?: DecodeProtocolScalarFn<Op> });

const identityStream = <T>(stream: T): T => stream;

interface OpTerminalSpec<Op extends UpstreamOp> {
  readonly expectsStream: (payload: UpstreamRequestPayload<Op>) => boolean;
  readonly decodeStream?: DecodeProtocolStreamFn<Op>;
  readonly wrapStream?: (
    stream: Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>,
  ) => UpstreamProtocolResponse<Op>;
  readonly decodeScalar?: DecodeProtocolScalarFn<Op>;
}

type OpTerminalSpecMap = {
  readonly [Op in UpstreamOp]: OpTerminalSpec<Op>;
};

const OP_TERMINAL_SPECS: OpTerminalSpecMap = Object.freeze({
  openaiChatCompletions: {
    expectsStream: () => true,
    decodeStream: (frames, { req, signal }) => decodeOpenAIChatCompletionsStream(frames, {
      signal,
      expectedChoices: req.payload.n ?? 1,
    }),
    wrapStream: identityStream,
  },
  openaiResponses: {
    expectsStream: () => true,
    decodeStream: (frames, { signal }) => decodeOpenAIResponsesStream(frames, { signal }),
    wrapStream: identityStream,
  },
  openaiResponsesCompact: {
    expectsStream: () => false,
    decodeScalar: (bytes, { head }) => parseJsonScalarBody<OpenAIResponsesCompactionResultEx>(bytes, head),
  },
  anthropicMessages: {
    expectsStream: () => true,
    decodeStream: (frames, { signal }) => decodeAnthropicMessagesStream(frames, { signal }),
    wrapStream: identityStream,
  },
  anthropicMessagesCountTokens: {
    expectsStream: () => false,
    decodeScalar: (bytes, { head }) => parseJsonScalarBody<Record<string, unknown>>(bytes, head),
  },
  geminiGenerateContent: {
    expectsStream: () => true,
    decodeStream: (frames, { signal }) => decodeGeminiGenerateContentStream(frames, { signal }),
    wrapStream: identityStream,
  },
  geminiGenerateContentCountTokens: {
    expectsStream: () => false,
    decodeScalar: (bytes, { head }) => parseJsonScalarBody<Record<string, unknown>>(bytes, head),
  },
  openaiCompletions: {
    expectsStream: payload => payload.stream === true,
    decodeStream: (frames, { signal }) => decodeOpenAICompletionsStream(frames, { signal }),
    wrapStream: identityStream,
    decodeScalar: (bytes, { head }) => parseJsonScalarBody<OpenAICompletionsResult>(bytes, head),
  },
  openaiEmbeddings: {
    expectsStream: () => false,
    decodeScalar: (bytes, { head }) => parseJsonScalarBody<Record<string, unknown>>(bytes, head),
  },
  openaiImagesGenerations: {
    expectsStream: payload => payload.stream === true,
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    wrapStream: identityStream,
    decodeScalar: (bytes, { head }) => parseJsonScalarBody<Record<string, unknown>>(bytes, head),
  },
  openaiImagesEdits: {
    expectsStream: payload => payload.parameters.stream === true || payload.parameters.stream === 'true',
    decodeStream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    wrapStream: identityStream,
    decodeScalar: (bytes, { head }) => parseJsonScalarBody<Record<string, unknown>>(bytes, head),
  },
  openaiAudioTranscriptions: {
    expectsStream: payload => payload.entries.some(entry => entry.name === 'stream' && entry.value === 'true'),
    decodeStream: (frames, { signal }) => decodeOpenAIAudioTranscriptionsStream(frames, { signal }),
    wrapStream: identityStream,
    decodeScalar: (bytes, { head }) => parseBufferedHttpBody(bytes, getHeader(head.headers, 'content-type')),
  },
  rerank: {
    expectsStream: () => false,
    decodeScalar: (bytes, { head }) => parseBufferedHttpBody(bytes, getHeader(head.headers, 'content-type')),
  },
  decision: {
    expectsStream: () => false,
    decodeScalar: (bytes, { head }) => parseBufferedHttpBody(bytes, getHeader(head.headers, 'content-type')),
  },
  alphaSearch: {
    expectsStream: () => false,
    decodeScalar: (bytes, { head }) => parseBufferedHttpBody(bytes, getHeader(head.headers, 'content-type')),
  },
});

export const createSendHttpStage = <Op extends UpstreamOp>(
  op: Op,
  options?: SendHttpStageOptions<Op>,
): Tail<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = defineSpace<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices>();
  const spec: OpTerminalSpec<Op> = OP_TERMINAL_SPECS[op];
  const stageName = options?.name ?? `upstream:${UPSTREAM_OP_SLUG[op]}:send-http`;
  const streamDecoder: DecodeProtocolStreamFn<Op> | undefined = options?.stream ?? spec.decodeStream;
  const scalarDecoder: DecodeProtocolScalarFn<Op> | undefined = options?.scalar ?? spec.decodeScalar;

  return space.stage.terminal({
    name: stageName,
    request: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
      upstream: required,
      model: required,
      payload: required,
    },
    response: {
      response: required,
      'http.dialStartedAt': required,
    },
    execute: async (req, scope) => {
      const sent = await sendRawHttp({
        upstream: req.upstream,
        url: req['http.url'],
        method: req['http.method'],
        headers: req['http.headers'],
        body: req['http.body'],
      }, scope);

      if (!sent.ok) {
        return {
          response: err({ kind: 'transport', error: sent.error }),
          'http.dialStartedAt': sent.dialStartedAt,
        };
      }

      if (sent.head.status < 200 || sent.head.status >= 300) {
        const read = await readResponseBytes(sent.body, scope.signal, sent.capture);
        if (!read.ok) {
          return {
            response: err({ kind: 'transport', error: read.error }),
            'http.dialStartedAt': sent.dialStartedAt,
          };
        }
        return {
          response: err({ kind: 'http', head: sent.head, body: read.bytes }),
          'http.dialStartedAt': sent.dialStartedAt,
        };
      }

      const head = options?.normalizeHead ? options.normalizeHead(sent.head) : sent.head;
      const contentType = getHeader(head.headers, 'content-type') ?? null;
      const isEventStream = isEventStreamMediaType(contentType ?? '');
      const wantStream = spec.expectsStream(req.payload);

      if (wantStream) {
        if (sent.body === null && isEventStream) {
          sent.capture?.finish();
          return {
            response: err({
              kind: 'transport',
              error: new UpstreamContractError(
                `Upstream returned ${head.status} text/event-stream with empty body`,
                {
                  status: head.status,
                  contentType,
                  bodySnippet: '<empty>',
                  headers: head.headers,
                },
              ),
              head,
            }),
            'http.dialStartedAt': sent.dialStartedAt,
          };
        }
        if (sent.body === null || !isEventStream) {
          const snippet = await readDiagnosticSnippet(sent.body, scope.signal, sent.capture);
          throw new UpstreamContractError(
            `Upstream returned ${head.status} with content-type "${contentType ?? 'unknown'}" instead of text/event-stream. Body: ${snippet}`,
            {
              status: head.status,
              contentType,
              bodySnippet: snippet,
              headers: head.headers,
            },
          );
        }

        if (streamDecoder === undefined || spec.wrapStream === undefined) {
          throw new Error(`No stream decoder configured for upstream op "${op}"`);
        }

        const readable = sent.body;
        const capture = sent.capture;
        const stream = createStream<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>(scope, producer => {
          // Register disposeSignal eagerly inside setup so unopened O(1)
          // disposal immediately cancels the socket and terminates capture.
          let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
          let byteChunksStarted = false;
          let cancelledByDispose = false;
          let cancelledByAbort = false;
          let reachedEof = false;
          let captureTerminated = false;
          const cancelState: { promise: Promise<void> | null } = { promise: null };

          const terminateCaptureCancel = (reason?: unknown): void => {
            if (captureTerminated) return;
            captureTerminated = true;
            capture?.cancel(reason);
          };

          const onDispose = (): void => {
            cancelledByDispose = true;
            terminateCaptureCancel();
            if (reachedEof) return;
            if (reader !== null) {
              cancelState.promise ??= reader.cancel().catch(() => {});
            } else if (!byteChunksStarted) {
              cancelState.promise ??= readable.cancel().catch(() => {});
            }
          };
          producer.disposeSignal.addEventListener('abort', onDispose, { once: true });

          const byteChunks = async function* (): AsyncGenerator<Result<Uint8Array, StreamTransportError>, void, void> {
            if (cancelledByDispose || producer.disposeSignal.aborted) {
              terminateCaptureCancel();
              return;
            }
            if (producer.signal.aborted) {
              cancelledByAbort = true;
              terminateCaptureCancel(producer.signal.reason);
              void readable.cancel(producer.signal.reason).catch(() => {});
              yield err(abortedStreamTransportError(producer.signal));
              return;
            }

            byteChunksStarted = true;
            reader = readable.getReader();

            const onAbort = (): void => {
              cancelledByAbort = true;
              cancelState.promise ??= reader?.cancel(producer.signal.reason).catch(() => {}) ?? null;
            };
            producer.signal.addEventListener('abort', onAbort, { once: true });

            try {
              while (true) {
                let step: ReadableStreamReadResult<Uint8Array>;
                try {
                  step = await reader.read();
                } catch (error) {
                  if (cancelledByDispose || producer.disposeSignal.aborted) {
                    terminateCaptureCancel();
                    return;
                  }
                  if (cancelledByAbort || producer.signal.aborted || isAbortError(error)) {
                    cancelledByAbort = true;
                    terminateCaptureCancel(producer.signal.aborted ? producer.signal.reason : error);
                    yield err(producer.signal.aborted
                      ? abortedStreamTransportError(producer.signal)
                      : { kind: 'aborted', reason: error });
                    return;
                  }
                  captureTerminated = true;
                  capture?.fail(error);
                  yield err({
                    kind: 'transport',
                    message: error instanceof Error ? error.message : String(error),
                    cause: error,
                  });
                  return;
                }

                if (step.done) {
                  // Cancelling a WHATWG ReadableStreamDefaultReader resolves pending
                  // reads with `{ done: true }`, so distinguish dispose, abort, and EOF.
                  if (cancelledByDispose || producer.disposeSignal.aborted) {
                    terminateCaptureCancel();
                    return;
                  }
                  if (cancelledByAbort || producer.signal.aborted) {
                    terminateCaptureCancel(producer.signal.reason);
                    yield err(abortedStreamTransportError(producer.signal));
                    return;
                  }
                  reachedEof = true;
                  captureTerminated = true;
                  capture?.finish();
                  return;
                }

                capture?.recordChunk(step.value);
                yield ok(step.value);
              }
            } finally {
              producer.signal.removeEventListener('abort', onAbort);
              producer.disposeSignal.removeEventListener('abort', onDispose);
              if (!captureTerminated) {
                terminateCaptureCancel(cancelledByAbort ? producer.signal.reason : undefined);
              }
              if (cancelState.promise !== null) {
                await cancelState.promise;
              } else if (!reachedEof && !cancelledByAbort && !cancelledByDispose) {
                try {
                  await reader.cancel();
                } catch {
                  // Underlying stream already closed or errored.
                }
              }
              try {
                reader.releaseLock();
              } catch {
                // Lock already released.
              }
              reader = null;
            }
          };

          return (async function* () {
            try {
              const frames = decodeSSEFrames(byteChunks());
              for await (const item of streamDecoder(frames, { req, head, signal: producer.signal })) {
                if (cancelledByDispose || producer.disposeSignal.aborted) return;
                yield item;
                if (!item.ok) return;
              }
            } finally {
              producer.disposeSignal.removeEventListener('abort', onDispose);
              if (!byteChunksStarted && !reachedEof) {
                terminateCaptureCancel();
                if (cancelState.promise !== null) {
                  await cancelState.promise;
                } else {
                  try {
                    await readable.cancel();
                  } catch {
                    // Underlying stream already closed or errored.
                  }
                }
              }
            }
          })();
        });

        return {
          response: upstreamOk(head, spec.wrapStream(stream)),
          'http.dialStartedAt': sent.dialStartedAt,
        };
      }

      if (isEventStream) {
        if (sent.body !== null) {
          try {
            await sent.body.cancel();
          } catch {
            // Underlying stream already closed or errored.
          }
        }
        sent.capture?.cancel();
        throw new UpstreamContractError(
          `Upstream returned ${head.status} text/event-stream for non-streaming operation`,
          { status: head.status, contentType, bodySnippet: '<event-stream>', headers: head.headers },
        );
      }

      if (scalarDecoder === undefined) {
        throw new Error(`No scalar decoder configured for upstream op "${op}"`);
      }

      const read = await readResponseBytes(sent.body, scope.signal, sent.capture);
      if (!read.ok) {
        return {
          response: err({ kind: 'transport', error: read.error, head }),
          'http.dialStartedAt': sent.dialStartedAt,
        };
      }

      const value = scalarDecoder(read.bytes, { req, head });
      return {
        response: upstreamOk(head, value),
        'http.dialStartedAt': sent.dialStartedAt,
      };
    },
  });
};
