import type { ChatTargetApi } from './lib/target-picker.ts';
import type {
  GatewayRequest,
  GatewayServices,
} from '../../common/space.ts';
import {
  optional,
  required,
  type Pipeline,
} from '@floway-dev/pipeline';
import {
  operationResponseSlots,
  type OperationResponse,
  type ProtocolOp,
  type ProtocolOpMap,
} from '@floway-dev/upstream';

export type { ChatTargetApi };

export const CHAT_EGRESS_REQUEST = {
  'inbound.http.headers': required,
  upstream: required,
  model: required,
  aliasRules: optional,
  payload: required,
} as const;

export const CHAT_ANTHROPIC_EGRESS_REQUEST = {
  ...CHAT_EGRESS_REQUEST,
  anthropicBeta: required,
} as const;

export const chatTranslatedResponseEdge = <
  SourceOp extends ProtocolOp,
  TargetOp extends ProtocolOp,
>() => ({
  needs: operationResponseSlots<TargetOp>(),
  provides: operationResponseSlots<SourceOp>(),
});

type ChatEgressOp =
  | ChatTargetApi
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContentCountTokens';

type ChatEgressRequest<Op extends ChatEgressOp> =
  Pick<GatewayRequest, 'inbound.http.headers' | 'upstream' | 'model'>
  & { aliasRules?: GatewayRequest['aliasRules'] }
  & ProtocolOpMap[Op]['request'];

export type ChatEgressPipeline<Op extends ChatEgressOp> = Pipeline<
  ChatEgressRequest<Op>,
  OperationResponse<Op>,
  GatewayServices
>;

export interface ChatEgressPipelines {
  readonly anthropicMessages: ChatEgressPipeline<'anthropicMessages'>;
  readonly geminiGenerateContent: ChatEgressPipeline<'geminiGenerateContent'>;
  readonly openaiChatCompletions: ChatEgressPipeline<'openaiChatCompletions'>;
  readonly openaiResponses: ChatEgressPipeline<'openaiResponses'>;
}

export interface ChatCountTokensEgressPipelines {
  readonly anthropicMessages: ChatEgressPipeline<'anthropicMessagesCountTokens'>;
  readonly geminiGenerateContent: ChatEgressPipeline<'geminiGenerateContentCountTokens'>;
}
