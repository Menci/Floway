import { authenticateRequestStage } from './common/stages/authenticate-request.ts';
import {
  createCopilotBuildHttpRequestStage,
  type CopilotBuildRequestFn,
} from './common/stages/build-http-request.ts';
import { captureQuotaStage } from './common/stages/capture-quota.ts';
import {
  copilotOpSpaces,
  type CopilotOp,
  type CopilotOpRequest,
} from './space.ts';
import type { Step } from '@floway-dev/pipeline';
import {
  decodeProtocolResponseStages,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type UpstreamPipeline,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type {
  BuiltCopilotHttpRequest,
  CopilotBuildRequestFn,
} from './common/stages/build-http-request.ts';

export interface ComposeCopilotPipelineOptions<Op extends CopilotOp> {
  readonly op: Op;
  readonly name?: string;
  readonly before: readonly Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>[];
  readonly buildRequest: CopilotBuildRequestFn<Op>;
}

export const composeCopilotPipeline = <Op extends CopilotOp>(
  options: ComposeCopilotPipelineOptions<Op>,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = copilotOpSpaces[options.op];
  const pipelineName = options.name ?? `copilot:${UPSTREAM_OP_SLUG[options.op]}`;
  const buildHttpRequestStage = createCopilotBuildHttpRequestStage(
    options.op,
    options.buildRequest,
  );
  const decodeProtocolResponseStage = decodeProtocolResponseStages[options.op] as unknown as Step<
    CopilotOpRequest<Op>,
    UpstreamResponse<Op>,
    UpstreamServices
  >;

  return space.compose(pipelineName, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      ...options.before,
      captureQuotaStage,
      authenticateRequestStage,
      buildHttpRequestStage,
      decodeProtocolResponseStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  });
};
