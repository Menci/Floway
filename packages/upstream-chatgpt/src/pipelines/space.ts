import type { ChatGPTResponsesLiteRequest } from '../responses-lite.ts';
import type { ChatGPTActiveAccount } from './common/lib/codex-request.ts';
import { defineSpace, type Space } from '@floway-dev/pipeline';
import type {
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamRequest,
  UpstreamResponse,
  UpstreamServices,
} from '@floway-dev/upstream';

export type ChatGPTResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';
export type ChatGPTImagesOp = 'openaiImagesGenerations' | 'openaiImagesEdits';

export type ChatGPTOp =
  | ChatGPTResponsesOp
  | 'alphaSearch'
  | ChatGPTImagesOp;

export interface ChatGPTExtraRequest {
  'chatgpt.account': ChatGPTActiveAccount;
  'chatgpt.movedFields': ChatGPTResponsesLiteRequest['movedFields'];
}

export type ChatGPTBaseRequest = UpstreamBaseRequest & ChatGPTExtraRequest;

export const chatgptBaseSpace = defineSpace<
  ChatGPTBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
>();

export type ChatGPTOpRequest<Op extends ChatGPTOp> = UpstreamRequest<Op> & ChatGPTExtraRequest;

export type ChatGPTOpSpace<Op extends ChatGPTOp> = Space<
  ChatGPTOpRequest<Op>,
  UpstreamResponse<Op>,
  UpstreamServices
>;

export type ChatGPTOpSpaceMap = {
  readonly [Op in ChatGPTOp]: ChatGPTOpSpace<Op>;
};

export const chatgptOpSpaces: ChatGPTOpSpaceMap = Object.freeze({
  openaiResponses: defineSpace<
    ChatGPTOpRequest<'openaiResponses'>,
    UpstreamResponse<'openaiResponses'>,
    UpstreamServices
  >(),
  openaiResponsesCompact: defineSpace<
    ChatGPTOpRequest<'openaiResponsesCompact'>,
    UpstreamResponse<'openaiResponsesCompact'>,
    UpstreamServices
  >(),
  alphaSearch: defineSpace<
    ChatGPTOpRequest<'alphaSearch'>,
    UpstreamResponse<'alphaSearch'>,
    UpstreamServices
  >(),
  openaiImagesGenerations: defineSpace<
    ChatGPTOpRequest<'openaiImagesGenerations'>,
    UpstreamResponse<'openaiImagesGenerations'>,
    UpstreamServices
  >(),
  openaiImagesEdits: defineSpace<
    ChatGPTOpRequest<'openaiImagesEdits'>,
    UpstreamResponse<'openaiImagesEdits'>,
    UpstreamServices
  >(),
});

export const chatgptOpSpace = <Op extends ChatGPTOp>(op: Op): ChatGPTOpSpace<Op> =>
  chatgptOpSpaces[op];
