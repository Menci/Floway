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

export const CHAT_BODY_REQUEST = {
  'inbound.http.headers': required,
  upstream: required,
  model: required,
  aliasRules: optional,
  payload: required,
} as const;

export const CHAT_ANTHROPIC_BODY_REQUEST = {
  ...CHAT_BODY_REQUEST,
  anthropicBeta: required,
} as const;

export const chatTranslatedResponseEdge = <
  SourceOp extends ProtocolOp,
  TargetOp extends ProtocolOp,
>() => ({
  needs: operationResponseSlots<TargetOp>(),
  provides: operationResponseSlots<SourceOp>(),
});

export type ChatBodyRequest<Op extends ChatTargetApi> =
  Pick<GatewayRequest, 'inbound.http.headers' | 'upstream' | 'model'>
  & { aliasRules?: GatewayRequest['aliasRules'] }
  & ProtocolOpMap[Op]['request'];

export type ChatBodyPipeline<Op extends ChatTargetApi> = Pipeline<
  ChatBodyRequest<Op>,
  OperationResponse<Op>,
  GatewayServices
>;

export interface ChatPeerBodies {
  readonly anthropicMessages: () => ChatBodyPipeline<'anthropicMessages'>;
  readonly geminiGenerateContent: () => ChatBodyPipeline<'geminiGenerateContent'>;
  readonly openaiChatCompletions: () => ChatBodyPipeline<'openaiChatCompletions'>;
  readonly openaiResponses: () => ChatBodyPipeline<'openaiResponses'>;
}
