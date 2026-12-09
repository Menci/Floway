import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  jsonResponseHeaders,
  renderOperationErrorResponse,
  sseHttpBody,
  sseResponseHeaders,
  wrapNonJsonApiError,
  wrapSseStream,
  type GatewayHttpResponse,
  type GatewayServices,
} from '../../../common/index.ts';
import type { OpenAIImagesOp } from '../lib/usage.ts';
import { defineSpace, isStream, required, type Step, type Stream } from '@floway-dev/pipeline';
import { eventFrame, sseCommentFrame, sseFrame, type SseWritableFrame } from '@floway-dev/protocols/common';
import { isOpenAIImagesErrorEvent, type OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import { UPSTREAM_OP_SLUG, type UpstreamStreamError } from '@floway-dev/upstream';

const KEEP_ALIVE_FRAME = sseCommentFrame('keepalive');

export const createEncodeOpenAIImagesHttpStage = <Op extends OpenAIImagesOp>(
  op: Op,
): Step<Record<never, never>, GatewayHttpResponse<Op>, GatewayServices> => {
  const space = defineSpace<
    Record<never, never>,
    GatewayHttpResponse<Op>,
    GatewayServices
  >();

  return space.stage.step({
    name: `gateway:${UPSTREAM_OP_SLUG[op]}:encode-http`,
    response: {
      needs: {
        response: required,
        'outbound.http.head': required,
      },
      consumes: ['response', 'outbound.http.head'],
      provides: {
        'inbound.http.head': required,
        'inbound.http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { response, 'outbound.http.head': headResult, ...rest } = res;

      if (!response.ok) {
        const rendered = renderOperationErrorResponse(headResult, response.error, {
          wrapNonJson: wrapNonJsonApiError,
        });
        return {
          ...rest,
          'inbound.http.head': rendered.head,
          'inbound.http.body': rendered.body,
        };
      }

      if (!headResult.ok) {
        throw new Error(`gateway:${UPSTREAM_OP_SLUG[op]}:encode-http: successful response arrived without outbound.http.head`);
      }

      const upstreamHead = headResult.value;
      const value = response.value;
      if (!isStream(value)) {
        return {
          ...rest,
          'inbound.http.head': {
            status: upstreamHead.status,
            headers: jsonResponseHeaders(upstreamHead),
          },
          'inbound.http.body': { kind: 'json', value },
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

      const stream = value as Stream<OpenAIImagesStreamItem, UpstreamStreamError>;
      const sseStream = wrapSseStream(scope, stream, () => ({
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
        'inbound.http.head': {
          status: 200,
          headers: sseResponseHeaders(upstreamHead),
        },
        'inbound.http.body': sseHttpBody(sseStream),
      };
    },
  });
};
