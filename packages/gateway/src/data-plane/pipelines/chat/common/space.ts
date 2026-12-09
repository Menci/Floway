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
} from '@floway-dev/pipeline';
import type { UpstreamOpMap, UpstreamPlugin } from '@floway-dev/upstream';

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
