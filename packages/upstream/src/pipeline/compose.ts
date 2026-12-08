import type { HttpRequestBody, ProtocolError } from './http.ts';
import {
  NON_BILLABLE_UPSTREAM_OPS,
  type NonBillableUpstreamOp,
  type UpstreamOp,
} from './ops.ts';
import {
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamOpSpace,
  type UpstreamPipeline,
  type UpstreamPipelineRequest,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from './space.ts';
import { httpTerminal } from './stages/http-terminal.ts';
import { parseHttpResponseStage } from './stages/parse-http-response.ts';
import { upstreamParseResponseStages } from './stages/parse-response.ts';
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

export interface ComposeUpstreamPipelineOptions<
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
> {
  readonly op: Op;
  readonly name?: string;
  readonly before?: readonly Step<UpstreamRequest<Op>, UpstreamResponse<Op>, S>[];
  readonly prepare: (
    req: UpstreamPipelineRequest<Op>,
    scope: UpstreamPrepareScope<S>,
  ) => PrepareUpstreamRequestResult<Op> | Promise<PrepareUpstreamRequestResult<Op>>;
}

const isPreparedResult = <Op extends UpstreamOp>(
  value: PrepareUpstreamRequestResult<Op>,
): value is Result<PreparedUpstreamHttpRequest<Op>, ProtocolError> =>
  'ok' in value && typeof value.ok === 'boolean';

export const composeUpstreamPipeline = <
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
>(
  options: ComposeUpstreamPipelineOptions<Op, S>,
): UpstreamPipeline<Op, S> => {
  const space = upstreamOpSpaces[options.op] as unknown as UpstreamOpSpace<Op, S>;
  const prefix = options.name ?? `upstream:${options.op}`;
  const isBillable = !NON_BILLABLE_UPSTREAM_OPS.has(options.op);

  const prepareStage = space.stage.step({
    name: `${prefix}:prepare`,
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
      const preparedOrResult = await options.prepare(req, scope);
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

  const parseResponseStage = upstreamParseResponseStages[options.op] as unknown as Step<
    UpstreamRequest<Op>,
    UpstreamResponse<Op>,
    S
  >;

  return space.compose(prefix, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      ...(options.before ?? []),
      prepareStage,
      parseResponseStage,
      parseHttpResponseStage,
      httpTerminal,
    ],
  });
};
