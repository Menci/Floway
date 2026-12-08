import { openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS, serializeSseFrame } from '../../../shared/sse.ts';
import { tokenUsageFromOpenAIImagesBody } from '../../../shared/telemetry/usage.ts';
import {
  gatewayHttpSpaces,
  jsonResponseHeaders,
  renderUpstreamErrorResponse,
  sseResponseHeaders,
  usageEntryFromTokenUsage,
  wrapNonJsonApiError,
  wrapSseByteStream,
  type GatewayHttpEdgeRequest,
  type GatewayHttpEdgeResponse,
  type GatewayServices,
  type MeteringUsageContext,
  type StreamUsageAccumulator,
} from '../../common/index.ts';
import { required, type Space } from '@floway-dev/pipeline';
import { eventFrame, sseCommentFrame, sseFrame } from '@floway-dev/protocols/common';
import {
  isOpenAIImagesCompletedEvent,
  isOpenAIImagesErrorEvent,
  type OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import { toInternalDebugError } from '@floway-dev/upstream';

export type OpenAIImagesOp = 'openaiImagesGenerations' | 'openaiImagesEdits';

const textEncoder = new TextEncoder();
const KEEP_ALIVE_BYTES = textEncoder.encode(serializeSseFrame(sseCommentFrame('keepalive')));

export const createOpenAIImagesStreamUsageAccumulator = <Op extends OpenAIImagesOp>(
  ctx: MeteringUsageContext<Op>,
): StreamUsageAccumulator<OpenAIImagesStreamItem> => {
  let sawCompleted = false;
  let completedUsage: ReturnType<typeof tokenUsageFromOpenAIImagesBody> = null;
  return {
    observe: item => {
      if (isOpenAIImagesCompletedEvent(item.event)) {
        sawCompleted = true;
        completedUsage = tokenUsageFromOpenAIImagesBody(item.event);
      }
    },
    finish: () => (
      sawCompleted
        ? [usageEntryFromTokenUsage(ctx.identity, completedUsage)]
        : []
    ),
  };
};

export const createEncodeOpenAIImagesHttpStage = <Op extends OpenAIImagesOp>(
  op: Op,
  options: {
    readonly name: string;
    readonly keepAliveIntervalMs?: number;
  },
) => {
  const space = gatewayHttpSpaces[op] as unknown as Space<
    GatewayHttpEdgeRequest<Op>,
    GatewayHttpEdgeResponse<Op>,
    GatewayServices
  >;
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  return space.stage.step({
    name: options.name,
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      consumes: ['http', 'outcome'],
      provides: {
        'http.status': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { http, outcome, ...rest } = res;

      if (outcome.kind === 'error') {
        const rendered = renderUpstreamErrorResponse(outcome.error, {
          http,
          wrapNonJson: wrapNonJsonApiError,
        });
        return {
          ...rest,
          'http.status': rendered.status,
          'http.headers': rendered.headers,
          'http.body': rendered.body,
        };
      }

      if (outcome.kind === 'result') {
        return {
          ...rest,
          'http.status': http?.status ?? 200,
          'http.headers': jsonResponseHeaders(http),
          'http.body': textEncoder.encode(JSON.stringify(outcome.value)),
        };
      }

      const encodeFailure = (error: unknown, producer: { readonly services: GatewayServices }): readonly Uint8Array[] => {
        const payload = openaiInternalErrorPayload(toInternalDebugError(error));
        producer.services.dump?.frame(eventFrame(payload));
        return [textEncoder.encode(serializeSseFrame(sseFrame(JSON.stringify(payload))))];
      };

      const byteStream = wrapSseByteStream(scope, outcome.stream, () => ({
        keepAliveBytes: KEEP_ALIVE_BYTES,
        keepAliveIntervalMs,
        panicLogMessage: 'Mid-stream panic while encoding OpenAI Images SSE',
        onEvent: ({ frame, event }, producer) => {
          producer.services.dump?.frame(eventFrame(event));
          if (isOpenAIImagesErrorEvent(event)) {
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          return [textEncoder.encode(serializeSseFrame(frame))];
        },
        onStreamError: (error, producer) => encodeFailure(error, producer),
        onPanic: (panic, producer) => encodeFailure(panic, producer),
      }));

      return {
        ...rest,
        'http.status': 200,
        'http.headers': sseResponseHeaders(http),
        'http.body': byteStream,
      };
    },
  });
};
