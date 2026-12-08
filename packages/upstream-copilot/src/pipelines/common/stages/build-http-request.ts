import { buildCopilotHeaders } from '../../../auth.ts';
import {
  copilotOpSpaces,
  type CopilotOp,
  type CopilotOpRequest,
} from '../../space.ts';
import {
  required,
  type HttpHeaders,
  type Step,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamModel,
  type UpstreamRequestPayload,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface BuiltCopilotHttpRequest {
  readonly path: string;
  readonly body: HttpRequestBody;
  readonly headers?: HttpHeaders;
}

export type CopilotBuildRequestFn<Op extends CopilotOp> = (args: {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly rawModelId: string;
  readonly headers: HttpHeaders;
}) => BuiltCopilotHttpRequest;

export const createCopilotBuildHttpRequestStage = <Op extends CopilotOp>(
  op: Op,
  buildRequest: CopilotBuildRequestFn<Op>,
): Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = copilotOpSpaces[op];

  return space.stage.step({
    name: `copilot:${UPSTREAM_OP_SLUG[op]}:build-http-request`,
    request: {
      needs: {
        upstream: required,
        model: required,
        payload: required,
        'copilot.rawModelId': required,
        'copilot.headers': required,
        'copilot.token': required,
        'copilot.baseUrl': required,
      },
      consumes: ['copilot.rawModelId', 'copilot.headers', 'copilot.token', 'copilot.baseUrl'],
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const {
        'copilot.rawModelId': rawModelId,
        'copilot.headers': copilotHeaders,
        'copilot.token': token,
        'copilot.baseUrl': baseUrl,
        ...rest
      } = req;

      const built = buildRequest({
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        rawModelId,
        headers: copilotHeaders,
      });

      const wireHeaders = buildCopilotHeaders(
        token,
        null,
        built.headers ?? copilotHeaders,
      );

      return await scope.next({
        ...rest,
        'http.url': `${baseUrl}${built.path}`,
        'http.method': 'POST',
        'http.headers': wireHeaders,
        'http.body': built.body,
      });
    },
  });
};
