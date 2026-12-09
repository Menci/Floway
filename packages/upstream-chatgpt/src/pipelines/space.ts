import type { ChatGPTActiveAccount } from './common/lib/codex-request.ts';
import { defineSpace, type Space } from '@floway-dev/pipeline';
import type {
  UpstreamOpBaseRequest,
  UpstreamResponse,
  UpstreamServices,
} from '@floway-dev/upstream';

export interface ChatGPTAccountCarrier {
  'chatgpt.account': ChatGPTActiveAccount;
}

export type ChatGPTOp =
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'alphaSearch'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits';

export interface ChatGPTOpRequest<Op extends ChatGPTOp>
  extends UpstreamOpBaseRequest<Op>, ChatGPTAccountCarrier {}

export type ChatGPTOpSpaceMap = {
  readonly [Op in ChatGPTOp]: Space<ChatGPTOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
};

export const chatgptOpSpaces: ChatGPTOpSpaceMap = Object.freeze({
  openaiResponses: defineSpace<ChatGPTOpRequest<'openaiResponses'>, UpstreamResponse<'openaiResponses'>, UpstreamServices>(),
  openaiResponsesCompact: defineSpace<ChatGPTOpRequest<'openaiResponsesCompact'>, UpstreamResponse<'openaiResponsesCompact'>, UpstreamServices>(),
  alphaSearch: defineSpace<ChatGPTOpRequest<'alphaSearch'>, UpstreamResponse<'alphaSearch'>, UpstreamServices>(),
  openaiImagesGenerations: defineSpace<ChatGPTOpRequest<'openaiImagesGenerations'>, UpstreamResponse<'openaiImagesGenerations'>, UpstreamServices>(),
  openaiImagesEdits: defineSpace<ChatGPTOpRequest<'openaiImagesEdits'>, UpstreamResponse<'openaiImagesEdits'>, UpstreamServices>(),
});
