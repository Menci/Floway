import {
  upstreamHttpProtocolError,
  type DownstreamHttpResponseBody,
  type HttpResponseHead,
  type HttpTransportError,
  type ProtocolError,
} from '../http.ts';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamOp,
  type UpstreamResult,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '../ops.ts';
import {
  upstreamOpSpaces,
  type UpstreamOpSpace,
  type UpstreamPipelineRequest,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '../space.ts';
import {
  err,
  getHeader,
  ok,
  optional,
  required,
  transformStream,
  type Result,
  type Step,
} from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import type { SseReadableFrame } from '@floway-dev/protocols/common';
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

const NON_SSE_SNIPPET_CHARS = 1024;

export type UpstreamScalarHttpBody = Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>;

export interface DecodeProtocolStreamContext<Op extends UpstreamOp> {
  readonly req: Pick<UpstreamPipelineRequest<Op>, 'upstream' | 'model' | 'payload'>;
  readonly head: HttpResponseHead;
  readonly signal: AbortSignal;
}

export interface DecodeProtocolScalarContext<Op extends UpstreamOp> {
  readonly req: Pick<UpstreamPipelineRequest<Op>, 'upstream' | 'model' | 'payload'>;
  readonly head: HttpResponseHead;
}

export type DecodeProtocolStreamFn<Op extends UpstreamOp> = (
  frames: AsyncIterable<Result<SseReadableFrame, HttpTransportError>>,
  context: DecodeProtocolStreamContext<Op>,
) => AsyncIterable<Result<UpstreamStreamEvent<Op>, UpstreamStreamError>>;

export type DecodeProtocolScalarFn<Op extends UpstreamOp> = (
  body: UpstreamScalarHttpBody,
  context: DecodeProtocolScalarContext<Op>,
) => Result<UpstreamResult<Op>, ProtocolError>;

export type DecodeProtocolResponseHandlers<Op extends UpstreamOp> = {
  readonly name?: string;
} & ([UpstreamStreamEvent<Op>] extends [never]
  ? { readonly stream?: never }
  : { readonly stream: DecodeProtocolStreamFn<Op> })
  & ([UpstreamResult<Op>] extends [never]
    ? { readonly scalar?: never }
    : { readonly scalar: DecodeProtocolScalarFn<Op> });

const upstreamSynthesisError = (message: string): ProtocolError => ({
  source: 'upstream',
  status: 502,
  body: { kind: 'text', text: message },
});

const transportFailureError = (error: HttpTransportError): ProtocolError => {
  if (error.kind === 'aborted') {
    const message = error.reason instanceof Error
      ? error.reason.message
      : 'Upstream request aborted';
    return {
      source: 'local',
      body: { kind: 'text', text: message },
    };
  }
  return upstreamSynthesisError(error.message);
};

const formatNonSseSnippet = (body: UpstreamScalarHttpBody): string => {
  if (body.kind === 'none') return '<empty>';
  const text = body.kind === 'text' ? body.text : JSON.stringify(body.value);
  if (text.length === 0) return '<empty>';
  if (text.length > NON_SSE_SNIPPET_CHARS) {
    return `${text.slice(0, NON_SSE_SNIPPET_CHARS)}...[truncated]`;
  }
  return text;
};

const unexpectedNonSseError = (
  head: HttpResponseHead,
  body: UpstreamScalarHttpBody,
): ProtocolError => {
  const contentType = getHeader(head.headers, 'content-type') ?? '';
  return upstreamSynthesisError(
    `Upstream returned ${head.status} with content-type "${contentType || 'unknown'}" instead of text/event-stream. Body: ${formatNonSseSnippet(body)}`,
  );
};

const invalidJsonResponseError = (
  head: HttpResponseHead,
  body: UpstreamScalarHttpBody,
): ProtocolError => {
  if (body.kind === 'none') {
    return upstreamSynthesisError(`Upstream returned invalid JSON (${head.status}): empty body`);
  }
  return upstreamSynthesisError(
    `Upstream returned invalid JSON (${head.status}): ${formatNonSseSnippet(body)}`,
  );
};

const parseJsonScalar = <T>(
  body: UpstreamScalarHttpBody,
  { head }: { readonly head: HttpResponseHead },
): Result<T, ProtocolError> => {
  if (body.kind !== 'json') {
    return err(invalidJsonResponseError(head, body));
  }
  return ok(body.value as T);
};

export const createDecodeProtocolResponseStage = <Op extends UpstreamOp>(
  op: Op,
  handlers: DecodeProtocolResponseHandlers<Op>,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  const stageName = handlers.name ?? `upstream:${UPSTREAM_OP_SLUG[op]}:decode-protocol-response`;
  const streamDecoder = handlers.stream as DecodeProtocolStreamFn<Op> | undefined;
  const scalarDecoder = handlers.scalar as DecodeProtocolScalarFn<Op> | undefined;

  return space.stage.step({
    name: stageName,
    request: {
      needs: {
        upstream: required,
        model: required,
        payload: required,
      },
    },
    response: {
      needs: {
        'http.head': required,
        'http.body': optional,
        'http.error': optional,
      },
      consumes: ['http.body', 'http.error'],
      provides: {
        response: required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'http.body': body, 'http.error': error, ...rest } = res;
      const head = res['http.head'];

      if (head === null) {
        if (error === undefined) {
          throw new Error('Invariant broken: http.head is null without http.error');
        }
        return { ...rest, response: err(transportFailureError(error)) };
      }

      if (body === undefined) {
        throw new Error('Invariant broken: http.head is present without http.body');
      }

      if (body.kind === 'error') {
        return { ...rest, response: err(transportFailureError(body.error)) };
      }

      if (head.status < 200 || head.status >= 300) {
        if (body.kind === 'sse') {
          scope.discard(body.stream);
          return { ...rest, response: err(upstreamHttpProtocolError(head, { kind: 'none' })) };
        }
        return { ...rest, response: err(upstreamHttpProtocolError(head, body)) };
      }

      if (body.kind === 'sse') {
        if (streamDecoder === undefined) {
          scope.discard(body.stream);
          return {
            ...rest,
            response: err(upstreamSynthesisError(
              `Upstream returned ${head.status} text/event-stream for non-streaming operation`,
            )),
          };
        }

        const stream = transformStream(scope, body.stream, (reader, producer) => (async function* () {
          try {
            for await (const item of streamDecoder(reader, { req, head, signal: producer.signal })) {
              yield item;
              if (!item.ok) return;
            }
          } finally {
            reader.discard();
          }
        })());

        return {
          ...rest,
          response: ok(stream) as UpstreamResponse<Op>['response'],
        };
      }

      if (scalarDecoder === undefined) {
        return {
          ...rest,
          response: err(unexpectedNonSseError(head, body)),
        };
      }

      return {
        ...rest,
        response: scalarDecoder(body, { req, head }) as UpstreamResponse<Op>['response'],
      };
    },
  });
};

export type DecodeProtocolResponseStageMap = {
  readonly [Op in UpstreamOp]: Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
};

export const decodeProtocolResponseStages: DecodeProtocolResponseStageMap = Object.freeze({
  openaiChatCompletions: createDecodeProtocolResponseStage('openaiChatCompletions', {
    stream: (frames, { req, signal }) => decodeOpenAIChatCompletionsStream(frames, {
      signal,
      expectedChoices: req.payload.n ?? 1,
    }),
  }),
  openaiResponses: createDecodeProtocolResponseStage('openaiResponses', {
    stream: (frames, { signal }) => decodeOpenAIResponsesStream(frames, { signal }),
  }),
  openaiResponsesCompact: createDecodeProtocolResponseStage('openaiResponsesCompact', {
    scalar: parseJsonScalar<OpenAIResponsesCompactionResultEx>,
  }),
  anthropicMessages: createDecodeProtocolResponseStage('anthropicMessages', {
    stream: (frames, { signal }) => decodeAnthropicMessagesStream(frames, { signal }),
  }),
  anthropicMessagesCountTokens: createDecodeProtocolResponseStage('anthropicMessagesCountTokens', {
    scalar: parseJsonScalar<Record<string, unknown>>,
  }),
  geminiGenerateContent: createDecodeProtocolResponseStage('geminiGenerateContent', {
    stream: (frames, { signal }) => decodeGeminiGenerateContentStream(frames, { signal }),
  }),
  geminiGenerateContentCountTokens: createDecodeProtocolResponseStage('geminiGenerateContentCountTokens', {
    scalar: parseJsonScalar<Record<string, unknown>>,
  }),
  openaiCompletions: createDecodeProtocolResponseStage('openaiCompletions', {
    stream: (frames, { signal }) => decodeOpenAICompletionsStream(frames, { signal }),
    scalar: parseJsonScalar<OpenAICompletionsResult>,
  }),
  openaiEmbeddings: createDecodeProtocolResponseStage('openaiEmbeddings', {
    scalar: parseJsonScalar<Record<string, unknown>>,
  }),
  openaiImagesGenerations: createDecodeProtocolResponseStage('openaiImagesGenerations', {
    stream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    scalar: parseJsonScalar<Record<string, unknown>>,
  }),
  openaiImagesEdits: createDecodeProtocolResponseStage('openaiImagesEdits', {
    stream: (frames, { signal }) => decodeOpenAIImagesStream(frames, { signal }),
    scalar: parseJsonScalar<Record<string, unknown>>,
  }),
  openaiAudioTranscriptions: createDecodeProtocolResponseStage('openaiAudioTranscriptions', {
    stream: (frames, { signal }) => decodeOpenAIAudioTranscriptionsStream(frames, { signal }),
    scalar: body => ok(body),
  }),
  rerank: createDecodeProtocolResponseStage('rerank', {
    scalar: body => ok(body),
  }),
  decision: createDecodeProtocolResponseStage('decision', {
    scalar: body => ok(body),
  }),
  alphaSearch: createDecodeProtocolResponseStage('alphaSearch', {
    scalar: body => ok(body),
  }),
});
