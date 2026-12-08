import { buildCopilotHeaders, resolveCopilotToken } from '../../../auth.ts';
import {
  copilotOpSpaces,
  parseCopilotSnapshotAuth,
  type CopilotBespokeOp,
  type CopilotOpRequest,
} from '../../dispatch.ts';
import {
  err,
  optional,
  required,
  type HttpHeaders,
  type Step,
} from '@floway-dev/pipeline';
import {
  NON_BILLABLE_UPSTREAM_OPS,
  UPSTREAM_OP_SLUG,
  type HttpRequestBody,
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

export type CopilotBuildRequestFn<Op extends CopilotBespokeOp> = (args: {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly rawModelId: string;
  readonly headers: HttpHeaders;
}) => BuiltCopilotHttpRequest;

export const createCopilotDispatchRequestStage = <Op extends CopilotBespokeOp>(
  op: Op,
  buildRequest: CopilotBuildRequestFn<Op>,
  name = `copilot:${UPSTREAM_OP_SLUG[op]}:dispatch-request`,
): Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = copilotOpSpaces[op];
  const isBillable = !NON_BILLABLE_UPSTREAM_OPS.has(op);

  return space.stage.step({
    name,
    request: {
      needs: {
        upstream: required,
        model: required,
        payload: required,
        'copilot.rawModelId': required,
        'copilot.headers': required,
      },
      consumes: ['copilot.rawModelId', 'copilot.headers'],
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: {
        'http.head': required,
        response: required,
      },
      provides: {
        usageModelKey: optional,
      },
    },
    shortCircuit: {
      'http.head': required,
      response: required,
    },
    execute: async (req, scope) => {
      const {
        'copilot.rawModelId': rawModelId,
        'copilot.headers': copilotHeaders,
        ...rest
      } = req;
      const auth = parseCopilotSnapshotAuth(req.upstream);
      const tokenResult = await resolveCopilotToken(
        auth,
        scope.services.fetcher(req.upstream),
        scope.services.repo,
        scope.signal,
      );
      if (!tokenResult.ok) {
        return {
          'http.head': null,
          response: err(tokenResult.error),
        };
      }

      const built = buildRequest({
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        rawModelId,
        headers: copilotHeaders,
      });

      const wireHeaders = buildCopilotHeaders(
        tokenResult.value.token,
        null,
        built.headers ?? copilotHeaders,
      );

      const res = await scope.next({
        ...rest,
        'http.url': `${tokenResult.value.baseUrl}${built.path}`,
        'http.method': 'POST',
        'http.headers': wireHeaders,
        'http.body': built.body,
      });

      if (
        isBillable
        && rawModelId !== req.model.upstreamModelId
        && res.response.ok
      ) {
        return {
          ...res,
          usageModelKey: rawModelId,
        };
      }
      return res;
    },
  });
};
