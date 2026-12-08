import type { ChatGPTResponsesLiteRequest } from '../../../responses-lite.ts';
import { defineSpace, type Space } from '@floway-dev/pipeline';
import type { UpstreamRequest, UpstreamResponse, UpstreamServices } from '@floway-dev/upstream';

export type ChatGPTResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

export interface ChatGPTResponsesRequest<Op extends ChatGPTResponsesOp> extends UpstreamRequest<Op> {
  'chatgpt.movedFields': ChatGPTResponsesLiteRequest['movedFields'];
}

export type ChatGPTResponsesOpSpace<Op extends ChatGPTResponsesOp> = Space<
  ChatGPTResponsesRequest<Op>,
  UpstreamResponse<Op>,
  UpstreamServices
>;

export const chatgptResponsesOpSpaces: {
  readonly [Op in ChatGPTResponsesOp]: ChatGPTResponsesOpSpace<Op>;
} = Object.freeze({
  openaiResponses: defineSpace<
    ChatGPTResponsesRequest<'openaiResponses'>,
    UpstreamResponse<'openaiResponses'>,
    UpstreamServices
  >(),
  openaiResponsesCompact: defineSpace<
    ChatGPTResponsesRequest<'openaiResponsesCompact'>,
    UpstreamResponse<'openaiResponsesCompact'>,
    UpstreamServices
  >(),
});
