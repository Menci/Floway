import { decodeFramedResponseOutcome } from './decode-protocol-response.ts';
import {
  decodeJsonObjectFromBufferedBody,
  formatBufferedBodySnippet,
} from '../../http/body.ts';
import {
  UpstreamContractError,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../../http/types.ts';
import type { UpstreamModel } from '../../model.ts';
import {
  operationOk,
  transportError,
  type OperationError,
} from '../error.ts';
import type { OutboundHttpFramedResponse } from '../http.ts';
import {
  PROTOCOL_OPS,
  type OpenAIResponsesAction,
  type OperationStreamError,
} from '../ops.ts';
import type { ProtocolOperationResult } from '../space.ts';
import {
  createStream,
  defineStep,
  getHeader,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  isEventStreamMediaType,
  type BufferedHttpBody,
} from '@floway-dev/protocols/common';
import {
  decodeOpenAIResponsesStream,
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

export interface DecodeOpenAIResponsesCompactContext {
  readonly req: {
    readonly model: UpstreamModel;
    readonly payload: CanonicalOpenAIResponsesPayload;
  };
  readonly head: HttpResponseHead;
}

export type DecodeOpenAIResponsesCompactFn = (
  body: BufferedHttpBody,
  context: DecodeOpenAIResponsesCompactContext,
) => Result<OpenAIResponsesCompactionResultEx, OperationError<never>>;

export interface DecodeOpenAIResponsesStageOptions {
  readonly name?: string;
  readonly compact?: DecodeOpenAIResponsesCompactFn;
}

const decodeDefaultCompactionResult: DecodeOpenAIResponsesCompactFn = (body, { head }) => {
  const parsed = decodeJsonObjectFromBufferedBody<OpenAIResponsesCompactionResultEx>(body, head);
  return parsed.ok ? parsed : transportError(parsed.error, head);
};

// Decodes both OpenAI Responses upstream modes onto the single
// `Stream<OpenAIResponsesStreamEventEx, OperationStreamError>` currency:
// - `action === 'generate'`: requires 2xx SSE frames and preserves
//   `outbound.http.dialStartedAt` for streaming TTFT/TPOT metering.
// - `action === 'compact'`: requires a 2xx unary compaction JSON body,
//   widens it into synthetic SSE events (`terminal: 'response.completed'`),
//   and omits `outbound.http.dialStartedAt` because unary compactions carry no
//   streaming token timing.
export const createDecodeOpenAIResponsesStage = (
  options?: DecodeOpenAIResponsesStageOptions,
) => {
  const stageName = options?.name ?? `upstream:${PROTOCOL_OPS.openaiResponses.slug}:decode-protocol-response`;
  const compactDecoder = options?.compact ?? decodeDefaultCompactionResult;

  return defineStep({
    name: stageName,
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        action: required<OpenAIResponsesAction>(),
      },
    },
    response: {
      needs: {
        'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
      consumes: ['outbound.http.framed', 'outbound.http.dialStartedAt'],
      provides: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const {
        'outbound.http.framed': framedResult,
        'outbound.http.dialStartedAt': dialStartedAt,
        ...rest
      } = res;
      const withDial = dialStartedAt === undefined
        ? {}
        : { 'outbound.http.dialStartedAt': dialStartedAt };

      const outcome = decodeFramedResponseOutcome('openaiResponses', framedResult);
      if (outcome.kind === 'error') {
        return {
          ...rest,
          ...withDial,
          response: outcome.response,
        };
      }

      const { head, body } = outcome;
      const contentType = getHeader(head.headers, 'content-type') ?? null;

      if (req.action === 'compact') {
        if (body.kind === 'sse') {
          scope.discard(body.stream);
          return {
            ...rest,
            response: transportError(
              new UpstreamContractError(
                `Upstream returned ${head.status} text/event-stream for OpenAI Responses compaction`,
                { status: head.status, contentType, bodySnippet: '<event-stream>', headers: head.headers },
              ),
              head,
            ),
          };
        }

        const decoded = compactDecoder(body, {
          req: { model: req.model, payload: req.payload },
          head,
        });
        if (!decoded.ok) {
          return {
            ...rest,
            response: decoded,
          };
        }

        const compaction = decoded.value;
        const stream = createStream(scope, producer =>
          (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
            for (const frame of openaiResponsesResultToEvents(
              compaction as unknown as OpenAIResponsesResultEx,
              { genericOutputItems: true, terminal: 'response.completed' },
            )) {
              if (producer.signal.aborted) return;
              yield ok(frame.event);
            }
          })());
        return {
          ...rest,
          response: operationOk(head, stream),
        };
      }

      if (body.kind === 'sse') {
        const sseStream = body.stream;
        const stream = createStream(scope, producer => (async function* () {
          const reader = producer.open(sseStream);
          try {
            for await (const item of decodeOpenAIResponsesStream(reader, { signal: producer.signal })) {
              yield item;
              if (!item.ok) return;
            }
          } finally {
            reader.discard();
          }
        })(), { moveResources: [sseStream] });

        return {
          ...rest,
          ...withDial,
          response: operationOk(head, stream),
        };
      }

      if (body.kind === 'none' && isEventStreamMediaType(contentType ?? '')) {
        return {
          ...rest,
          ...withDial,
          response: transportError(
            new UpstreamContractError(
              `Upstream returned ${head.status} text/event-stream with empty body`,
              { status: head.status, contentType, bodySnippet: '<empty>', headers: head.headers },
            ),
            head,
          ),
        };
      }

      const snippet = formatBufferedBodySnippet(body);
      return {
        ...rest,
        ...withDial,
        response: transportError(
          new UpstreamContractError(
            `Upstream returned ${head.status} with content-type "${contentType ?? 'unknown'}" instead of text/event-stream for streaming operation "openaiResponses". Body: ${snippet}`,
            { status: head.status, contentType, bodySnippet: snippet, headers: head.headers },
          ),
          head,
        ),
      };
    },
  });
};
