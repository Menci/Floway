import type { CopilotAuth } from '../auth.ts';
import { parseCopilotUpstreamConfig } from '../config.ts';
import { captureQuotaStage } from './common/stages/capture-quota.ts';
import {
  createCopilotDispatchRequestStage,
  type CopilotBuildRequestFn,
} from './common/stages/dispatch-request.ts';
import {
  defineSpace,
  type HttpHeaders,
  type Space,
  type Step,
} from '@floway-dev/pipeline';
import {
  decodeProtocolResponseStages,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type UpstreamPipeline,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type {
  BuiltCopilotHttpRequest,
  CopilotBuildRequestFn,
} from './common/stages/dispatch-request.ts';

export type CopilotBespokeOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact';

export interface CopilotExtraRequest {
  'copilot.rawModelId': string;
  'copilot.headers': HttpHeaders;
}

export type CopilotOpRequest<Op extends CopilotBespokeOp> = UpstreamRequest<Op> & CopilotExtraRequest;

export type CopilotOpSpace<Op extends CopilotBespokeOp> = Space<
  CopilotOpRequest<Op>,
  UpstreamResponse<Op>,
  UpstreamServices
>;

export type CopilotOpSpaceMap = {
  readonly [Op in CopilotBespokeOp]: CopilotOpSpace<Op>;
};

export const copilotOpSpaces: CopilotOpSpaceMap = Object.freeze({
  anthropicMessages: defineSpace<CopilotOpRequest<'anthropicMessages'>, UpstreamResponse<'anthropicMessages'>, UpstreamServices>(),
  anthropicMessagesCountTokens: defineSpace<CopilotOpRequest<'anthropicMessagesCountTokens'>, UpstreamResponse<'anthropicMessagesCountTokens'>, UpstreamServices>(),
  openaiChatCompletions: defineSpace<CopilotOpRequest<'openaiChatCompletions'>, UpstreamResponse<'openaiChatCompletions'>, UpstreamServices>(),
  openaiResponses: defineSpace<CopilotOpRequest<'openaiResponses'>, UpstreamResponse<'openaiResponses'>, UpstreamServices>(),
  openaiResponsesCompact: defineSpace<CopilotOpRequest<'openaiResponsesCompact'>, UpstreamResponse<'openaiResponsesCompact'>, UpstreamServices>(),
});

export const parseCopilotSnapshotAuth = (upstream: UpstreamSnapshot): CopilotAuth => {
  if (upstream.kind !== 'copilot') {
    throw new Error(`Expected copilot upstream record, got ${upstream.kind}`);
  }
  const config = parseCopilotUpstreamConfig(
    upstream.config,
    (field, expected) => new Error(`Malformed copilot upstream config: ${field} must be ${expected}`),
  );
  return {
    id: upstream.id,
    githubHost: config.githubHost,
    githubToken: config.githubToken,
  };
};

export interface ComposeCopilotBespokePipelineOptions<Op extends CopilotBespokeOp> {
  readonly op: Op;
  readonly name?: string;
  readonly before: readonly Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>[];
  readonly buildRequest: CopilotBuildRequestFn<Op>;
}

export const composeCopilotBespokePipeline = <Op extends CopilotBespokeOp>(
  options: ComposeCopilotBespokePipelineOptions<Op>,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = copilotOpSpaces[options.op];
  const pipelineName = options.name ?? `copilot:${UPSTREAM_OP_SLUG[options.op]}`;
  const dispatchRequestStage = createCopilotDispatchRequestStage(
    options.op,
    options.buildRequest,
    `${pipelineName}:dispatch-request`,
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
      dispatchRequestStage,
      decodeProtocolResponseStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  });
};
