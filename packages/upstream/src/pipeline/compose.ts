import type { ProtocolError } from './http.ts';
import {
  NON_BILLABLE_UPSTREAM_OPS,
  type NonBillableUpstreamOp,
  type UpstreamOp,
  type UpstreamOutcome,
} from './ops.ts';
import {
  defineUpstreamOpSpace,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamPipeline,
  type UpstreamPipelineEntry,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from './space.ts';
import { createHeaderFilterStage, type InboundHeaderMatcher } from './stages/filter-headers.ts';
import { httpTerminal } from './stages/http-terminal.ts';
import { createParseResponseStage, type ParseResponseSpec } from './stages/parse-response.ts';
import {
  optional,
  required,
  type HttpHeaders,
  type Logger,
  type Result,
  type Step,
  type Tail,
} from '@floway-dev/pipeline';

export type PreparedUpstreamHttpRequest<Op extends UpstreamOp = UpstreamOp> = {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array | null;
} & (Op extends NonBillableUpstreamOp
  ? { readonly usageModelKey?: never }
  : {
      // Dispatched model key when it differs from `model.upstreamModelId` on a
      // billable operation. Emitted as `usageModelKey` only on non-error outcomes.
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
  readonly headerAllowlist?: readonly InboundHeaderMatcher[];
  readonly before?: readonly Step<UpstreamRequest<Op>, UpstreamResponse<Op>, S>[];
  readonly prepare: (
    facts: UpstreamPipelineEntry<Op>,
    scope: UpstreamPrepareScope<S>,
  ) => PrepareUpstreamRequestResult<Op> | Promise<PrepareUpstreamRequestResult<Op>>;
  readonly response: ParseResponseSpec<Op>;
  readonly tail?: Tail<UpstreamBaseRequest, UpstreamBaseResponse, S>;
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
  const space = defineUpstreamOpSpace<Op, S>();
  const prefix = options.name ?? `upstream:${options.op}`;
  const isBillable = !NON_BILLABLE_UPSTREAM_OPS.has(options.op);

  const prepareStage = space.stage.step({
    name: `${prefix}:prepare`,
    request: {
      needs: UPSTREAM_PIPELINE_ENTRY,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      provides: {
        usageModelKey: optional,
      },
    },
    shortCircuit: {
      http: required,
      outcome: required,
    },
    execute: async (facts, scope) => {
      const preparedOrResult = await options.prepare(facts, scope);
      let prepared: PreparedUpstreamHttpRequest<Op>;
      if (isPreparedResult(preparedOrResult)) {
        if (!preparedOrResult.ok) {
          return {
            http: null,
            outcome: {
              kind: 'error',
              error: preparedOrResult.error,
            } as UpstreamOutcome<Op>,
          };
        }
        prepared = preparedOrResult.value;
      } else {
        prepared = preparedOrResult;
      }

      const answer = await scope.next({
        ...facts,
        'http.url': prepared.url,
        'http.method': prepared.method,
        'http.headers': prepared.headers,
        'http.body': prepared.body,
      });

      const dispatchedModelKey: string | undefined = prepared.usageModelKey;
      if (
        isBillable
        && dispatchedModelKey !== undefined
        && dispatchedModelKey !== facts.model.upstreamModelId
        && answer.outcome.kind !== 'error'
      ) {
        return {
          ...answer,
          usageModelKey: dispatchedModelKey,
        };
      }
      return answer;
    },
  });

  const steps: Step<UpstreamRequest<Op>, UpstreamResponse<Op>, S>[] = [];
  if (options.headerAllowlist !== undefined) {
    steps.push(createHeaderFilterStage(options.headerAllowlist, `${prefix}:filter-headers`));
  }
  if (options.before !== undefined) {
    steps.push(...options.before);
  }
  steps.push(
    prepareStage,
    createParseResponseStage(options.op, options.response, `${prefix}:parse-response`),
  );

  return space.compose(prefix, {
    request: UPSTREAM_PIPELINE_ENTRY,
    response: UPSTREAM_PIPELINE_EXIT,
    stages: [...steps, options.tail ?? httpTerminal],
  });
};
