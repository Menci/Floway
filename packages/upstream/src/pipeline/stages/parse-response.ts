import {
  upstreamHttpProtocolError,
  type DownstreamHttpResponseBody,
  type HttpResponseHead,
  type HttpTransportError,
  type ProtocolError,
  type UpstreamHttpResponseBody,
} from '../http.ts';
import type {
  UpstreamOp,
  UpstreamStreamError,
} from '../ops.ts';
import {
  upstreamOpSpaces,
  type UpstreamOpSpace,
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
  type Scope,
  type StageScope,
  type Step,
  type Stream,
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

export type UpstreamSseFrameDecoder<TEvent> = (
  frames: AsyncIterable<Result<SseReadableFrame, HttpTransportError>>,
  signal: AbortSignal,
) => AsyncIterable<Result<TEvent, UpstreamStreamError>>;

export const upstreamSynthesisError = (message: string): ProtocolError => ({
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

const formatNonSseSnippet = (
  body: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>,
): string => {
  if (body.kind === 'none') return '<empty>';
  const text = body.kind === 'text' ? body.text : JSON.stringify(body.value);
  if (text.length === 0) return '<empty>';
  if (text.length > NON_SSE_SNIPPET_CHARS) {
    return `${text.slice(0, NON_SSE_SNIPPET_CHARS)}...[truncated]`;
  }
  return text;
};

export const unexpectedNonSseError = (
  head: HttpResponseHead,
  body: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>,
): ProtocolError => {
  const contentType = getHeader(head.headers, 'content-type') ?? '';
  return upstreamSynthesisError(
    `Upstream returned ${head.status} with content-type "${contentType || 'unknown'}" instead of text/event-stream. Body: ${formatNonSseSnippet(body)}`,
  );
};

const invalidJsonResponseError = (
  head: HttpResponseHead,
  body: Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>,
): ProtocolError => {
  if (body.kind === 'none') {
    return upstreamSynthesisError(`Upstream returned invalid JSON (${head.status}): empty body`);
  }
  return upstreamSynthesisError(
    `Upstream returned invalid JSON (${head.status}): ${formatNonSseSnippet(body)}`,
  );
};

export const decodeUpstreamSseStream = <TEvent>(
  scope: StageScope<UpstreamServices>,
  sseStream: Stream<SseReadableFrame, HttpTransportError>,
  decoder: UpstreamSseFrameDecoder<TEvent>,
): Stream<TEvent, UpstreamStreamError> =>
  transformStream(scope, sseStream, (reader, producer) => (async function* () {
    try {
      for await (const item of decoder(reader, producer.signal)) {
        yield item;
        if (!item.ok) return;
      }
    } finally {
      reader.discard();
    }
  })());

export type ResolvedUpstream2xxBody = Exclude<UpstreamHttpResponseBody, { readonly kind: 'error' }>;

export const resolveUpstream2xxBody = (
  scope: Pick<Scope, 'discard'>,
  head: HttpResponseHead | null,
  body: UpstreamHttpResponseBody | undefined,
  error: HttpTransportError | undefined,
): Result<{ readonly head: HttpResponseHead; readonly body: ResolvedUpstream2xxBody }, ProtocolError> => {
  if (head === null) {
    if (error === undefined) {
      throw new Error('Invariant broken: http.head is null without http.error');
    }
    return err(transportFailureError(error));
  }

  if (body === undefined) {
    throw new Error('Invariant broken: http.head is present without http.body');
  }

  if (body.kind === 'error') {
    return err(transportFailureError(body.error));
  }

  if (head.status < 200 || head.status >= 300) {
    if (body.kind === 'sse') {
      scope.discard(body.stream);
      return err(upstreamHttpProtocolError(head, { kind: 'none' }));
    }
    return err(upstreamHttpProtocolError(head, body));
  }

  return ok({ head, body });
};

const createPureSseParseStage = <
  Op extends 'openaiChatCompletions' | 'openaiResponses' | 'anthropicMessages' | 'geminiGenerateContent',
>(
  op: Op,
  decode: (
    frames: AsyncIterable<Result<SseReadableFrame, HttpTransportError>>,
    signal: AbortSignal,
    req: UpstreamRequest<Op>,
  ) => AsyncIterable<Result<UpstreamResponse<Op>['response'] extends Result<Stream<infer E, UpstreamStreamError>, ProtocolError> ? E : never, UpstreamStreamError>>,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  return space.stage.step({
    name: `upstream:${op}:parse-response`,
    request: {
      needs: { payload: required },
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
      const resolved = resolveUpstream2xxBody(scope, res['http.head'], body, error);
      if (!resolved.ok) {
        return { ...rest, response: resolved };
      }

      if (resolved.value.body.kind !== 'sse') {
        return {
          ...rest,
          response: err(unexpectedNonSseError(resolved.value.head, resolved.value.body)),
        };
      }

      const stream = decodeUpstreamSseStream(
        scope,
        resolved.value.body.stream,
        (frames, signal) => decode(frames, signal, req as unknown as UpstreamRequest<Op>),
      );
      return {
        ...rest,
        response: ok(stream) as UpstreamResponse<Op>['response'],
      };
    },
  });
};

const createScalarJsonParseStage = <
  Op extends 'openaiResponsesCompact' | 'anthropicMessagesCountTokens' | 'geminiGenerateContentCountTokens' | 'openaiEmbeddings',
>(
  op: Op,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  return space.stage.step({
    name: `upstream:${op}:parse-response`,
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
      const resolved = resolveUpstream2xxBody(scope, res['http.head'], body, error);
      if (!resolved.ok) {
        return { ...rest, response: resolved };
      }

      const resolvedBody = resolved.value.body;
      if (resolvedBody.kind === 'sse') {
        scope.discard(resolvedBody.stream);
        return {
          ...rest,
          response: err(upstreamSynthesisError(
            `Upstream returned ${resolved.value.head.status} text/event-stream for non-streaming operation`,
          )),
        };
      }
      if (resolvedBody.kind !== 'json') {
        return {
          ...rest,
          response: err(invalidJsonResponseError(resolved.value.head, resolvedBody)),
        };
      }

      return {
        ...rest,
        response: ok(resolvedBody.value as OpenAIResponsesCompactionResultEx & Record<string, unknown>) as UpstreamResponse<Op>['response'],
      };
    },
  });
};

const createScalarBufferedParseStage = <
  Op extends 'rerank' | 'decision' | 'alphaSearch',
>(
  op: Op,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  return space.stage.step({
    name: `upstream:${op}:parse-response`,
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
      const resolved = resolveUpstream2xxBody(scope, res['http.head'], body, error);
      if (!resolved.ok) {
        return { ...rest, response: resolved };
      }

      const resolvedBody = resolved.value.body;
      if (resolvedBody.kind === 'sse') {
        scope.discard(resolvedBody.stream);
        return {
          ...rest,
          response: err(upstreamSynthesisError(
            `Upstream returned ${resolved.value.head.status} text/event-stream for non-streaming operation`,
          )),
        };
      }

      return {
        ...rest,
        response: ok(resolvedBody),
      };
    },
  });
};

const createSseOrJsonParseStage = <
  Op extends 'openaiCompletions' | 'openaiImagesGenerations' | 'openaiImagesEdits',
>(
  op: Op,
  decode: UpstreamSseFrameDecoder<
    Op extends 'openaiCompletions'
      ? import('@floway-dev/protocols/openai-completions').OpenAICompletionsStreamEventEx
      : import('@floway-dev/protocols/openai-images').OpenAIImagesStreamItem
  >,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  return space.stage.step({
    name: `upstream:${op}:parse-response`,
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
      const resolved = resolveUpstream2xxBody(scope, res['http.head'], body, error);
      if (!resolved.ok) {
        return { ...rest, response: resolved };
      }

      const resolvedBody = resolved.value.body;
      if (resolvedBody.kind === 'sse') {
        const stream = decodeUpstreamSseStream(scope, resolvedBody.stream, decode);
        return {
          ...rest,
          response: ok(stream) as UpstreamResponse<Op>['response'],
        };
      }

      if (resolvedBody.kind !== 'json') {
        return {
          ...rest,
          response: err(invalidJsonResponseError(resolved.value.head, resolvedBody)),
        };
      }

      return {
        ...rest,
        response: ok(resolvedBody.value as OpenAICompletionsResult & Record<string, unknown>) as UpstreamResponse<Op>['response'],
      };
    },
  });
};

const parseOpenAIAudioTranscriptionsResponseStage = upstreamOpSpaces.openaiAudioTranscriptions.stage.step({
  name: 'upstream:openaiAudioTranscriptions:parse-response',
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
    const resolved = resolveUpstream2xxBody(scope, res['http.head'], body, error);
    if (!resolved.ok) {
      return { ...rest, response: resolved };
    }

    const resolvedBody = resolved.value.body;
    if (resolvedBody.kind === 'sse') {
      const stream = decodeUpstreamSseStream(
        scope,
        resolvedBody.stream,
        (frames, signal) => decodeOpenAIAudioTranscriptionsStream(frames, { signal }),
      );
      return { ...rest, response: ok(stream) };
    }

    return { ...rest, response: ok(resolvedBody) };
  },
});

export type UpstreamParseResponseStageMap = {
  readonly [Op in UpstreamOp]: Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
};

export const upstreamParseResponseStages: UpstreamParseResponseStageMap = Object.freeze({
  openaiChatCompletions: createPureSseParseStage(
    'openaiChatCompletions',
    (frames, signal, req) => decodeOpenAIChatCompletionsStream(frames, {
      signal,
      expectedChoices: req.payload.n ?? 1,
    }),
  ),
  openaiResponses: createPureSseParseStage(
    'openaiResponses',
    (frames, signal) => decodeOpenAIResponsesStream(frames, { signal }),
  ),
  openaiResponsesCompact: createScalarJsonParseStage('openaiResponsesCompact'),
  anthropicMessages: createPureSseParseStage(
    'anthropicMessages',
    (frames, signal) => decodeAnthropicMessagesStream(frames, { signal }),
  ),
  anthropicMessagesCountTokens: createScalarJsonParseStage('anthropicMessagesCountTokens'),
  geminiGenerateContent: createPureSseParseStage(
    'geminiGenerateContent',
    (frames, signal) => decodeGeminiGenerateContentStream(frames, { signal }),
  ),
  geminiGenerateContentCountTokens: createScalarJsonParseStage('geminiGenerateContentCountTokens'),
  openaiCompletions: createSseOrJsonParseStage(
    'openaiCompletions',
    (frames, signal) => decodeOpenAICompletionsStream(frames, { signal }),
  ),
  openaiEmbeddings: createScalarJsonParseStage('openaiEmbeddings'),
  openaiImagesGenerations: createSseOrJsonParseStage(
    'openaiImagesGenerations',
    (frames, signal) => decodeOpenAIImagesStream(frames, { signal }),
  ),
  openaiImagesEdits: createSseOrJsonParseStage(
    'openaiImagesEdits',
    (frames, signal) => decodeOpenAIImagesStream(frames, { signal }),
  ),
  openaiAudioTranscriptions: parseOpenAIAudioTranscriptionsResponseStage,
  rerank: createScalarBufferedParseStage('rerank'),
  decision: createScalarBufferedParseStage('decision'),
  alphaSearch: createScalarBufferedParseStage('alphaSearch'),
});
