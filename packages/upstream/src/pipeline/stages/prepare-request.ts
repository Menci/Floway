import type { HttpRequestBody, ProtocolError } from '../http.ts';
import {
  NON_BILLABLE_UPSTREAM_OPS,
  UPSTREAM_OP_SLUG,
  type NonBillableUpstreamOp,
  type UpstreamOp,
} from '../ops.ts';
import {
  UPSTREAM_PIPELINE_REQUEST,
  upstreamOpSpaces,
  type UpstreamOpSpace,
  type UpstreamPipelineRequest,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '../space.ts';
import {
  err,
  optional,
  required,
  type HttpHeaders,
  type Logger,
  type Result,
  type Step,
} from '@floway-dev/pipeline';

export type PreparedUpstreamHttpRequest<Op extends UpstreamOp = UpstreamOp> = {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
} & (Op extends NonBillableUpstreamOp
  ? { readonly usageModelKey?: never }
  : {
      // Dispatched model key when it differs from `model.upstreamModelId` on a
      // billable operation. Emitted as `usageModelKey` only on non-error responses.
      readonly usageModelKey?: string;
    });

export type PrepareUpstreamRequestResult<Op extends UpstreamOp = UpstreamOp> =
  | Result<PreparedUpstreamHttpRequest<Op>, ProtocolError>
  | PreparedUpstreamHttpRequest<Op>;

export interface UpstreamPrepareScope<S extends UpstreamServices = UpstreamServices> {
  readonly services: S;
  readonly log: Logger;
  readonly signal: AbortSignal;
  readonly detach: (worker: (services: S, log: Logger) => void | Promise<void>) => void;
}

export type UpstreamPrepareFn<
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
> = (
  req: UpstreamPipelineRequest<Op>,
  scope: UpstreamPrepareScope<S>,
) => PrepareUpstreamRequestResult<Op> | Promise<PrepareUpstreamRequestResult<Op>>;

const isPreparedResult = <Op extends UpstreamOp>(
  value: PrepareUpstreamRequestResult<Op>,
): value is Result<PreparedUpstreamHttpRequest<Op>, ProtocolError> =>
  'ok' in value && typeof value.ok === 'boolean';

export const createPrepareRequestStage = <
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
>(
  op: Op,
  prepare: UpstreamPrepareFn<Op, S>,
  name = `upstream:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, S> => {
  const space = upstreamOpSpaces[op] as unknown as UpstreamOpSpace<Op, S>;
  const isBillable = !NON_BILLABLE_UPSTREAM_OPS.has(op);

  return space.stage.step({
    name,
    request: {
      needs: UPSTREAM_PIPELINE_REQUEST,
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
      const preparedOrResult = await prepare(req, scope);
      let prepared: PreparedUpstreamHttpRequest<Op>;
      if (isPreparedResult(preparedOrResult)) {
        if (!preparedOrResult.ok) {
          return {
            'http.head': null,
            response: err(preparedOrResult.error),
          };
        }
        prepared = preparedOrResult.value;
      } else {
        prepared = preparedOrResult;
      }

      const res = await scope.next({
        ...req,
        'http.url': prepared.url,
        'http.method': prepared.method,
        'http.headers': prepared.headers,
        'http.body': prepared.body,
      });

      const dispatchedModelKey: string | undefined = prepared.usageModelKey;
      if (
        isBillable
        && dispatchedModelKey !== undefined
        && dispatchedModelKey !== req.model.upstreamModelId
        && res.response.ok
      ) {
        return {
          ...res,
          usageModelKey: dispatchedModelKey,
        };
      }
      return res;
    },
  });
};
