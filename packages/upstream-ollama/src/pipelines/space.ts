import type { OllamaUpstreamConfig } from '../config.ts';
import { defineSpace, type Space } from '@floway-dev/pipeline';
import type {
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamRequest,
  UpstreamResponse,
  UpstreamServices,
} from '@floway-dev/upstream';

export type OllamaOp =
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'openaiCompletions'
  | 'openaiEmbeddings'
  | 'openaiAudioTranscriptions'
  | 'decision';

export interface OllamaExtraRequest {
  'ollama.config': OllamaUpstreamConfig;
}

export type OllamaBaseRequest = UpstreamBaseRequest & OllamaExtraRequest;

export const ollamaBaseSpace = defineSpace<
  OllamaBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
>();

export type OllamaOpRequest<Op extends OllamaOp> = UpstreamRequest<Op> & OllamaExtraRequest;

export type OllamaOpSpace<Op extends OllamaOp> = Space<
  OllamaOpRequest<Op>,
  UpstreamResponse<Op>,
  UpstreamServices
>;

export type OllamaOpSpaceMap = {
  readonly [Op in OllamaOp]: OllamaOpSpace<Op>;
};

export const ollamaOpSpaces: OllamaOpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<OllamaOpRequest<'openaiChatCompletions'>, UpstreamResponse<'openaiChatCompletions'>, UpstreamServices>(),
  openaiResponses: defineSpace<OllamaOpRequest<'openaiResponses'>, UpstreamResponse<'openaiResponses'>, UpstreamServices>(),
  openaiResponsesCompact: defineSpace<OllamaOpRequest<'openaiResponsesCompact'>, UpstreamResponse<'openaiResponsesCompact'>, UpstreamServices>(),
  anthropicMessages: defineSpace<OllamaOpRequest<'anthropicMessages'>, UpstreamResponse<'anthropicMessages'>, UpstreamServices>(),
  anthropicMessagesCountTokens: defineSpace<OllamaOpRequest<'anthropicMessagesCountTokens'>, UpstreamResponse<'anthropicMessagesCountTokens'>, UpstreamServices>(),
  openaiCompletions: defineSpace<OllamaOpRequest<'openaiCompletions'>, UpstreamResponse<'openaiCompletions'>, UpstreamServices>(),
  openaiEmbeddings: defineSpace<OllamaOpRequest<'openaiEmbeddings'>, UpstreamResponse<'openaiEmbeddings'>, UpstreamServices>(),
  openaiAudioTranscriptions: defineSpace<OllamaOpRequest<'openaiAudioTranscriptions'>, UpstreamResponse<'openaiAudioTranscriptions'>, UpstreamServices>(),
  decision: defineSpace<OllamaOpRequest<'decision'>, UpstreamResponse<'decision'>, UpstreamServices>(),
});

export const ollamaOpSpace = <Op extends OllamaOp>(op: Op): OllamaOpSpace<Op> =>
  ollamaOpSpaces[op] as OllamaOpSpace<Op>;
