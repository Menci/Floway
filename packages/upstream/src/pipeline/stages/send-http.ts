import { sendHttp } from '../../http/send.ts';
import {
  outboundHttpRawResponse,
  type OutboundHttpRawResponseBody,
} from '../../http/types.ts';
import {
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '../space.ts';
import {
  err,
  ok,
  optional,
  required,
  type Tail,
} from '@floway-dev/pipeline';

export interface SendHttpStageOptions {
  readonly name?: string;
}

export const createSendHttpStage = (
  options?: SendHttpStageOptions,
): Tail<UpstreamBaseRequest, UpstreamBaseResponse, UpstreamServices> =>
  upstreamBaseSpace.stage.terminal({
    name: options?.name ?? 'upstream:send-http',
    request: {
      'outbound.http.url': required,
      'outbound.http.method': required,
      'outbound.http.headers': required,
      'outbound.http.body': required,
      upstream: required,
    },
    response: {
      'outbound.http.raw': required,
      'outbound.http.dialStartedAt': optional,
    },
    execute: async (req, scope) => {
      const sent = await sendHttp({
        upstream: req.upstream,
        url: req['outbound.http.url'],
        method: req['outbound.http.method'],
        headers: req['outbound.http.headers'],
        body: req['outbound.http.body'],
      }, scope);

      if (!sent.ok) {
        return {
          'outbound.http.raw': err(sent.error),
          ...(sent.dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': sent.dialStartedAt }),
        };
      }

      let claimed = false;
      const rawBody = sent.body;
      const rawRecorder = sent.recorder;
      const bodyResource = scope.createResource<OutboundHttpRawResponseBody>({
        setup: ({ control }) => ({
          open: () => {
            claimed = true;
            control.finish();
            return { body: rawBody, recorder: rawRecorder };
          },
          dispose: async () => {
            if (claimed) return;
            rawRecorder?.cancel();
            if (rawBody !== null) {
              try {
                await rawBody.cancel();
              } catch {
                // Underlying stream already closed or errored.
              }
            }
          },
        }),
      });

      return {
        'outbound.http.raw': ok(outboundHttpRawResponse(sent.head, bodyResource)),
        'outbound.http.dialStartedAt': sent.dialStartedAt,
      };
    },
  });
