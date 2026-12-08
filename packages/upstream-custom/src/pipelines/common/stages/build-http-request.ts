import { required, type HttpHeaders, type Step } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  upstreamOpSpaces,
  type UpstreamOp,
  type UpstreamOpSpace,
  type UpstreamPipelineRequest,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export interface BuiltCustomHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
}

export type BuildCustomHttpRequestFn<Op extends UpstreamOp> = (
  req: UpstreamPipelineRequest<Op>,
) => BuiltCustomHttpRequest;

export const createBuildCustomHttpRequestStage = <Op extends UpstreamOp>(
  op: Op,
  build: BuildCustomHttpRequestFn<Op>,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  return space.stage.step({
    name: `custom:${UPSTREAM_OP_SLUG[op]}:build-http-request`,
    request: {
      needs: UPSTREAM_PIPELINE_REQUEST,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const built = build(req);
      return await scope.next({
        ...req,
        'http.url': built.url,
        'http.method': built.method,
        'http.headers': built.headers,
        'http.body': built.body,
      });
    },
  });
};
