import { defineSpace, type Space } from '@floway-dev/pipeline';
import type {
  UpstreamRequest,
  UpstreamResponse,
  UpstreamServices,
} from '@floway-dev/upstream';

export type KimiCodeOp =
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens';

export type KimiCodeLane = 'fast' | 'standard';

export interface KimiCodeExtraRequest {
  'kimi.modelId': string;
  'kimi.lane': KimiCodeLane;
}

export type KimiCodeOpRequest<Op extends KimiCodeOp> = UpstreamRequest<Op> & KimiCodeExtraRequest;

export type KimiCodeOpSpace<Op extends KimiCodeOp> = Space<
  KimiCodeOpRequest<Op>,
  UpstreamResponse<Op>,
  UpstreamServices
>;

export type KimiCodeOpSpaceMap = {
  readonly [Op in KimiCodeOp]: KimiCodeOpSpace<Op>;
};

export const kimiCodeOpSpaces: KimiCodeOpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<KimiCodeOpRequest<'openaiChatCompletions'>, UpstreamResponse<'openaiChatCompletions'>, UpstreamServices>(),
  openaiResponses: defineSpace<KimiCodeOpRequest<'openaiResponses'>, UpstreamResponse<'openaiResponses'>, UpstreamServices>(),
  anthropicMessages: defineSpace<KimiCodeOpRequest<'anthropicMessages'>, UpstreamResponse<'anthropicMessages'>, UpstreamServices>(),
  anthropicMessagesCountTokens: defineSpace<KimiCodeOpRequest<'anthropicMessagesCountTokens'>, UpstreamResponse<'anthropicMessagesCountTokens'>, UpstreamServices>(),
});
