import type { ChatTargetApi } from './lib/target-picker.ts';
import {
  gatewayCoreResponseSlots,
  type GatewayCoreOutput,
  type GatewayRequest,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../common/space.ts';
import {
  optional,
  required,
  type Pipeline,
} from '@floway-dev/pipeline';
import type {
  ProtocolOp,
  ProtocolOpMap,
} from '@floway-dev/upstream';

export type { ChatTargetApi };

export const CHAT_TARGET_REQUEST = {
  'inbound.http.headers': required,
  upstream: required,
  model: required,
  aliasRules: optional,
  payload: required,
} as const;

export const CHAT_ANTHROPIC_TARGET_REQUEST = {
  ...CHAT_TARGET_REQUEST,
  anthropicBeta: required,
} as const;

export const chatTranslatedResponseEdge = <
  SourceOp extends ProtocolOp,
  TargetOp extends ProtocolOp,
>() => ({
  needs: gatewayCoreResponseSlots<TargetOp>(),
  provides: {
    ...gatewayCoreResponseSlots<SourceOp>(),
    upstreamTranslation: optional<UpstreamTranslationMeta>(),
  },
});

type ChatTargetOp =
  | ChatTargetApi
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContentCountTokens';

type ChatTargetRequest<Op extends ChatTargetOp> =
  Pick<GatewayRequest, 'inbound.http.headers' | 'upstream' | 'model'>
  & { aliasRules?: GatewayRequest['aliasRules'] }
  & ProtocolOpMap[Op]['request'];

export type ChatTargetPipeline<Op extends ChatTargetOp> = Pipeline<
  ChatTargetRequest<Op>,
  GatewayCoreOutput<Op>,
  GatewayServices
>;

export interface ChatTargetPipelines {
  readonly anthropicMessages: ChatTargetPipeline<'anthropicMessages'>;
  readonly geminiGenerateContent: ChatTargetPipeline<'geminiGenerateContent'>;
  readonly openaiChatCompletions: ChatTargetPipeline<'openaiChatCompletions'>;
  readonly openaiResponses: ChatTargetPipeline<'openaiResponses'>;
}

export interface ChatCountTokensTargetPipelines {
  readonly anthropicMessages: ChatTargetPipeline<'anthropicMessagesCountTokens'>;
  readonly geminiGenerateContent: ChatTargetPipeline<'geminiGenerateContentCountTokens'>;
}
