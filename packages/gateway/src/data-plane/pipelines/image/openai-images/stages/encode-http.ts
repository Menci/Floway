import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  jsonResponseHeaders,
  renderUpstreamErrorResponse,
  sseHttpBody,
  sseResponseHeaders,
  wrapNonJsonApiError,
  wrapSseStream,
  type GatewayHttpEdgeResponse,
  type GatewayHttpOpBaseRequest,
  type GatewayServices,
} from '../../../common/index.ts';
import type { OpenAIImagesOp } from '../lib/usage.ts';
import { defineSpace, isStream, required, type Step } from '@floway-dev/pipeline';
import { eventFrame, sseCommentFrame, sseFrame, type SseWritableFrame } from '@floway-dev/protocols/common';
import { isOpenAIImagesErrorEvent } from '@floway-dev/protocols/openai-images';
import { UPSTREAM_OP_SLUG } from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');

export const createEncodeOpenAIImagesHttpStage = <Op extends OpenAIImagesOp>(
  op: Op,
): Step<GatewayHttpOpBaseRequest<Op>, GatewayHttpEdgeResponse<Op>, GatewayServices> => {
  const space = defineSpace<
    GatewayHttpOpBaseRequest<Op>,
    GatewayHttpEdgeResponse<Op>,
    GatewayServices
  >();

  return space.stage.step({
    name: `gateway:${UPSTREAM_OP_SLUG[op]}:encode-http`,
    response: {
      needs: {
        response: required,
      },
      consumes: ['response'],
      provides: {
        'http.head': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { response, ...rest } = res;

      if (!response.ok) {
        const rendered = renderUpstreamErrorResponse(response.error, {
          wrapNonJson: wrapNonJsonApiError,
        });
        return {
          ...rest,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      const { head: upstreamHead, value } = response.value;
      if (!isStream(value)) {
        return {
          ...rest,
          'http.head': {
            status: upstreamHead.status,
            headers: jsonResponseHeaders(upstreamHead),
          },
          'http.body': { kind: 'json', value },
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

      const sseStream = wrapSseStream(scope, value, () => ({
        keepAliveFrame: KEEP_ALIVE_FRAME,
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
