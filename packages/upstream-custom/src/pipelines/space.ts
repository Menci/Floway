import type { CustomUpstreamConfig } from '../config.ts';
import { defineSpace, type Space } from '@floway-dev/pipeline';
import type {
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamOp,
  UpstreamRequest,
  UpstreamResponse,
  UpstreamServices,
} from '@floway-dev/upstream';

export interface CustomExtraRequest {
  'custom.config': CustomUpstreamConfig;
}

export type CustomBaseRequest = UpstreamBaseRequest & CustomExtraRequest;

export const customBaseSpace = defineSpace<
  CustomBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
>();

export type CustomOpRequest<Op extends UpstreamOp> = UpstreamRequest<Op> & CustomExtraRequest;

export type CustomOpSpace<Op extends UpstreamOp> = Space<
  CustomOpRequest<Op>,
  UpstreamResponse<Op>,
  UpstreamServices
>;

export type CustomOpSpaceMap = {
  readonly [Op in UpstreamOp]: CustomOpSpace<Op>;
};

export const customOpSpaces: CustomOpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<CustomOpRequest<'openaiChatCompletions'>, UpstreamResponse<'openaiChatCompletions'>, UpstreamServices>(),
  openaiResponses: defineSpace<CustomOpRequest<'openaiResponses'>, UpstreamResponse<'openaiResponses'>, UpstreamServices>(),
  openaiResponsesCompact: defineSpace<CustomOpRequest<'openaiResponsesCompact'>, UpstreamResponse<'openaiResponsesCompact'>, UpstreamServices>(),
  anthropicMessages: defineSpace<CustomOpRequest<'anthropicMessages'>, UpstreamResponse<'anthropicMessages'>, UpstreamServices>(),
  anthropicMessagesCountTokens: defineSpace<CustomOpRequest<'anthropicMessagesCountTokens'>, UpstreamResponse<'anthropicMessagesCountTokens'>, UpstreamServices>(),
  geminiGenerateContent: defineSpace<CustomOpRequest<'geminiGenerateContent'>, UpstreamResponse<'geminiGenerateContent'>, UpstreamServices>(),
  geminiGenerateContentCountTokens: defineSpace<CustomOpRequest<'geminiGenerateContentCountTokens'>, UpstreamResponse<'geminiGenerateContentCountTokens'>, UpstreamServices>(),
  openaiCompletions: defineSpace<CustomOpRequest<'openaiCompletions'>, UpstreamResponse<'openaiCompletions'>, UpstreamServices>(),
  openaiEmbeddings: defineSpace<CustomOpRequest<'openaiEmbeddings'>, UpstreamResponse<'openaiEmbeddings'>, UpstreamServices>(),
  openaiImagesGenerations: defineSpace<CustomOpRequest<'openaiImagesGenerations'>, UpstreamResponse<'openaiImagesGenerations'>, UpstreamServices>(),
  openaiImagesEdits: defineSpace<CustomOpRequest<'openaiImagesEdits'>, UpstreamResponse<'openaiImagesEdits'>, UpstreamServices>(),
  openaiAudioTranscriptions: defineSpace<CustomOpRequest<'openaiAudioTranscriptions'>, UpstreamResponse<'openaiAudioTranscriptions'>, UpstreamServices>(),
  rerank: defineSpace<CustomOpRequest<'rerank'>, UpstreamResponse<'rerank'>, UpstreamServices>(),
  decision: defineSpace<CustomOpRequest<'decision'>, UpstreamResponse<'decision'>, UpstreamServices>(),
  alphaSearch: defineSpace<CustomOpRequest<'alphaSearch'>, UpstreamResponse<'alphaSearch'>, UpstreamServices>(),
});

export const customOpSpace = <Op extends UpstreamOp>(op: Op): CustomOpSpace<Op> =>
  customOpSpaces[op] as CustomOpSpace<Op>;
