import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../../../../shared/sse.ts';
import {
  gatewayHttpSpaces,
  jsonResponseHeaders,
  renderUpstreamErrorResponse,
  sseResponseHeaders,
  wrapNonJsonApiError,
  wrapSseStream,
  type GatewayHttpEdgeRequest,
  type GatewayHttpEdgeResponse,
  type GatewayServices,
} from '../../../common/index.ts';
import type { OpenAIImagesOp } from '../usage.ts';
import { isStream, required, type Space } from '@floway-dev/pipeline';
import { eventFrame, sseCommentFrame, sseFrame, type SseWritableFrame } from '@floway-dev/protocols/common';
import { isOpenAIImagesErrorEvent } from '@floway-dev/protocols/openai-images';
import { sseHttpBody, UPSTREAM_OP_SLUG } from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');

export interface EncodeOpenAIImagesHttpStageOptions {
  readonly name?: string;
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeOpenAIImagesHttpStage = <Op extends OpenAIImagesOp>(
  op: Op,
  options: EncodeOpenAIImagesHttpStageOptions = {},
) => {
  const space = gatewayHttpSpaces[op] as unknown as Space<
    GatewayHttpEdgeRequest<Op>,
    GatewayHttpEdgeResponse<Op>,
    GatewayServices
  >;
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;

  return space.stage.step({
    name: options.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:encode-http`,
    response: {
      needs: {
        'upstream.head': required,
        response: required,
      },
      consumes: ['upstream.head', 'response'],
      provides: {
        'http.head': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'upstream.head': upstreamHead, response, ...rest } = res;

      if (!response.ok) {
        const rendered = renderUpstreamErrorResponse(response.error, {
          head: upstreamHead,
          wrapNonJson: wrapNonJsonApiError,
        });
        return {
          ...rest,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      if (!isStream(response.value)) {
        return {
          ...rest,
          'http.head': {
            status: upstreamHead?.status ?? 200,
            headers: jsonResponseHeaders(upstreamHead),
          },
          'http.body': { kind: 'json', value: response.value },
        };
      }

      const encodeFailure = (
        error: unknown,
        producer: { readonly services: GatewayServices },
      ): readonly SseWritableFrame[] => {
        const payload = openaiInternalErrorPayload(toInternalDebugError(error));
        producer.services.dump?.frame(eventFrame(payload));
        return [sseFrame(JSON.stringify(payload))];
      };

      const sseStream = wrapSseStream(scope, response.value, () => ({
        keepAliveFrame: KEEP_ALIVE_FRAME,
        keepAliveIntervalMs,
        panicLogMessage: 'Mid-stream panic while encoding OpenAI Images SSE',
        onEvent: ({ frame, event }, producer) => {
          producer.services.dump?.frame(eventFrame(event));
          if (isOpenAIImagesErrorEvent(event)) {
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
          return [frame];
        },
        onStreamError: (error, producer) => encodeFailure(error, producer),
        onPanic: (panic, producer) => encodeFailure(panic, producer),
      }));

      return {
        ...rest,
        'http.head': {
          status: 200,
          headers: sseResponseHeaders(upstreamHead),
        },
        'http.body': sseHttpBody(sseStream),
      };
    },
  });
};
