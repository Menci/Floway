import type { ChatTargetApi } from './target-picker.ts';
import type {
  GatewayCoreOpRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../../common/space.ts';
import {
  required,
  type PickSpec,
  type Pipeline,
} from '@floway-dev/pipeline';

export type { ChatTargetApi };

export const CHAT_BODY_REQUEST = {
  'inbound.headers': required,
  candidate: required,
  upstream: required,
  model: required,
  payload: required,
} as const;

export const CHAT_BODY_RESPONSE = {
  'http.head': required,
  response: required,
} as const;

export type ChatBodyRequest<Op extends ChatTargetApi> = PickSpec<
  GatewayCoreOpRequest<Op>,
  typeof CHAT_BODY_REQUEST
>;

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
