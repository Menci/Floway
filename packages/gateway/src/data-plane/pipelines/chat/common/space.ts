import type { ChatTargetApi } from './lib/target-picker.ts';
import type {
  GatewayCoreOpBaseRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../../common/space.ts';
import {
  optional,
  required,
  type PickSpec,
  type Pipeline,
} from '@floway-dev/pipeline';
import type { UpstreamOpRequestFields } from '@floway-dev/upstream';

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
  PickSpec<GatewayCoreOpBaseRequest<Op>, typeof CHAT_BODY_REQUEST> & UpstreamOpRequestFields<Op>;

export type ChatBodyResponse<Op extends ChatTargetApi> = PickSpec<
  GatewayCoreOpResponse<Op>,
  typeof CHAT_BODY_RESPONSE
>;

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
