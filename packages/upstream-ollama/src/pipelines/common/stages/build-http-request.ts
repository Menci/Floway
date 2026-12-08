import { required, type HttpHeaders, type Step } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  UPSTREAM_OP_SLUG,
  upstreamOpSpaces,
  type UpstreamOp,
  type UpstreamOpSpace,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export interface BuiltOllamaHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
}

export type BuildOllamaHttpRequestFn<Op extends UpstreamOp> = (
  req: Pick<UpstreamRequest<Op>, 'upstream' | 'model' | 'payload'>,
) => BuiltOllamaHttpRequest;

export const createBuildOllamaHttpRequestStage = <Op extends UpstreamOp>(
  op: Op,
  build: BuildOllamaHttpRequestFn<Op>,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  return space.stage.step({
    name: `ollama:${UPSTREAM_OP_SLUG[op]}:build-http-request`,
    request: {
      needs: {
        upstream: required,
        model: required,
        payload: required,
      },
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
