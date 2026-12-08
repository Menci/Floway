import type { CopilotAuth } from '../auth.ts';
import { parseCopilotUpstreamConfig } from '../config.ts';
import {
  defineSpace,
  type HttpHeaders,
  type Result,
  type Space,
} from '@floway-dev/pipeline';
import type {
  ProtocolError,
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamRequest,
  UpstreamResponse,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export type CopilotOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'decision';

export interface CopilotExtraRequest {
  'copilot.rawModelId': string;
  'copilot.headers': HttpHeaders;
  'copilot.token': string;
  'copilot.baseUrl': string;
}

export type CopilotBaseRequest = UpstreamBaseRequest & CopilotExtraRequest;

export interface CopilotBaseResponse extends UpstreamBaseResponse {
  response: Result<unknown, ProtocolError>;
}

export const copilotBaseSpace = defineSpace<
  CopilotBaseRequest,
  CopilotBaseResponse,
  UpstreamServices
>();

export type CopilotOpRequest<Op extends CopilotOp> = UpstreamRequest<Op> & CopilotExtraRequest;

export type CopilotOpSpace<Op extends CopilotOp> = Space<
  CopilotOpRequest<Op>,
  UpstreamResponse<Op>,
  UpstreamServices
>;

export type CopilotOpSpaceMap = {
  readonly [Op in CopilotOp]: CopilotOpSpace<Op>;
};

export const copilotOpSpaces: CopilotOpSpaceMap = Object.freeze({
  anthropicMessages: defineSpace<CopilotOpRequest<'anthropicMessages'>, UpstreamResponse<'anthropicMessages'>, UpstreamServices>(),
  anthropicMessagesCountTokens: defineSpace<CopilotOpRequest<'anthropicMessagesCountTokens'>, UpstreamResponse<'anthropicMessagesCountTokens'>, UpstreamServices>(),
  openaiChatCompletions: defineSpace<CopilotOpRequest<'openaiChatCompletions'>, UpstreamResponse<'openaiChatCompletions'>, UpstreamServices>(),
  openaiResponses: defineSpace<CopilotOpRequest<'openaiResponses'>, UpstreamResponse<'openaiResponses'>, UpstreamServices>(),
  openaiResponsesCompact: defineSpace<CopilotOpRequest<'openaiResponsesCompact'>, UpstreamResponse<'openaiResponsesCompact'>, UpstreamServices>(),
  openaiEmbeddings: defineSpace<CopilotOpRequest<'openaiEmbeddings'>, UpstreamResponse<'openaiEmbeddings'>, UpstreamServices>(),
  openaiImagesGenerations: defineSpace<CopilotOpRequest<'openaiImagesGenerations'>, UpstreamResponse<'openaiImagesGenerations'>, UpstreamServices>(),
  openaiImagesEdits: defineSpace<CopilotOpRequest<'openaiImagesEdits'>, UpstreamResponse<'openaiImagesEdits'>, UpstreamServices>(),
  decision: defineSpace<CopilotOpRequest<'decision'>, UpstreamResponse<'decision'>, UpstreamServices>(),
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
