import { UPSTREAM_OP_SLUG, type UpstreamOp } from './ops.ts';
import {
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamOpSpace,
  type UpstreamPipeline,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from './space.ts';
import { decodeProtocolResponseStages } from './stages/decode-protocol-response.ts';
import {
  createPrepareRequestStage,
  type UpstreamPrepareFn,
} from './stages/prepare-request.ts';
import { readHttpResponseStage } from './stages/read-http-response.ts';
import { sendHttpStage } from './stages/send-http.ts';
import type { Step } from '@floway-dev/pipeline';

export type {
  PreparedUpstreamHttpRequest,
  PrepareUpstreamRequestResult,
  UpstreamPrepareFn,
  UpstreamPrepareScope,
} from './stages/prepare-request.ts';

export interface ComposeUpstreamPipelineOptions<
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
> {
  readonly op: Op;
  readonly name?: string;
  readonly before?: readonly Step<UpstreamRequest<Op>, UpstreamResponse<Op>, S>[];
  readonly prepare: UpstreamPrepareFn<Op, S>;
}

export const composeUpstreamPipeline = <
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
>(
  options: ComposeUpstreamPipelineOptions<Op, S>,
): UpstreamPipeline<Op, S> => {
  const space = upstreamOpSpaces[options.op] as unknown as UpstreamOpSpace<Op, S>;
  const prefix = options.name ?? `upstream:${UPSTREAM_OP_SLUG[options.op]}`;
  const prepareRequestStage = createPrepareRequestStage(
    options.op,
    options.prepare,
    `${prefix}:prepare-request`,
  );
  const decodeProtocolResponseStage = decodeProtocolResponseStages[options.op] as unknown as Step<
    UpstreamRequest<Op>,
    UpstreamResponse<Op>,
    S
  >;

  return space.compose(prefix, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      ...(options.before ?? []),
      prepareRequestStage,
      decodeProtocolResponseStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  });
};
