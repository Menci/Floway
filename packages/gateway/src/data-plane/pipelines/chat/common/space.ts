import type { ChatTargetApi } from './lib/target-picker.ts';
import type {
  GatewayCoreAttemptOutput,
  GatewayCoreBaseRequest,
  GatewayServices,
} from '../../common/space.ts';
import {
  optional,
  required,
  type Pipeline,
  type Result,
} from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOp,
  UpstreamOperationError,
  UpstreamOpMap,
  UpstreamPlugin,
  UpstreamProtocolResponse,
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

export const CHAT_BODY_RESPONSE = {
  response: required,
  'outbound.http.head': required,
  'outbound.http.dialStartedAt': optional,
} as const;

export const chatBodyResponseSlots = <Op extends UpstreamOp>() => ({
  response: required<Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>>(),
  'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
  'outbound.http.dialStartedAt': optional<number>(),
});

export const chatTranslatedResponseEdge = <
  SourceOp extends UpstreamOp,
  TargetOp extends UpstreamOp,
>() => ({
  needs: chatBodyResponseSlots<TargetOp>(),
  provides: chatBodyResponseSlots<SourceOp>(),
});

export type ChatBodyRequest<Op extends ChatTargetApi> =
  Pick<GatewayCoreBaseRequest, 'inbound.http.headers' | 'upstream' | 'model'>
  & { aliasRules?: GatewayCoreBaseRequest['aliasRules'] }
  & UpstreamOpMap[Op]['request'];

export type ChatBodyResponse<Op extends ChatTargetApi> = GatewayCoreAttemptOutput<Op>;

export type ChatBodyPipeline<Op extends ChatTargetApi> = Pipeline<
  ChatBodyRequest<Op>,
  ChatBodyResponse<Op>,
  GatewayServices
>;

export interface ChatPeerBodies {
  readonly anthropicMessages: () => ChatBodyPipeline<'anthropicMessages'>;
  readonly geminiGenerateContent: () => ChatBodyPipeline<'geminiGenerateContent'>;
  readonly openaiChatCompletions: () => ChatBodyPipeline<'openaiChatCompletions'>;
  readonly openaiResponses: () => ChatBodyPipeline<'openaiResponses'>;
}

export interface ChatBodyDeps<Op extends ChatTargetApi = never> {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: Omit<ChatPeerBodies, Op>;
}
