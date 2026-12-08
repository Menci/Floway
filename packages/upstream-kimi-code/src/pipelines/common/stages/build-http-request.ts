import {
  kimiCodeOpSpaces,
  type KimiCodeLane,
  type KimiCodeOp,
  type KimiCodeOpRequest,
  type KimiCodeOpSpace,
} from '../../space.ts';
import { required, type HttpHeaders, type Step } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamRequestPayload,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface BuiltKimiCodeHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
}

export type BuildKimiCodeHttpRequestFn<Op extends KimiCodeOp> = (args: {
  readonly upstream: UpstreamSnapshot;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly modelId: string;
  readonly lane: KimiCodeLane;
}) => BuiltKimiCodeHttpRequest;

export const createBuildKimiCodeHttpRequestStage = <Op extends KimiCodeOp>(
  op: Op,
  build: BuildKimiCodeHttpRequestFn<Op>,
): Step<KimiCodeOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = kimiCodeOpSpaces[op] as KimiCodeOpSpace<Op>;
  return space.stage.step({
    name: `kimi-code:${UPSTREAM_OP_SLUG[op]}:build-http-request`,
    request: {
      needs: {
        upstream: required,
        payload: required,
        'kimi.modelId': required,
        'kimi.lane': required,
      },
      consumes: ['kimi.modelId', 'kimi.lane'],
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const {
        'kimi.modelId': modelId,
        'kimi.lane': lane,
        ...rest
      } = req;
      const built = build({
        upstream: req.upstream,
        payload: req.payload,
        modelId,
        lane,
      });
      return await scope.next({
        ...rest,
        'http.url': built.url,
        'http.method': built.method,
        'http.headers': built.headers,
        'http.body': built.body,
      });
    },
  });
};
