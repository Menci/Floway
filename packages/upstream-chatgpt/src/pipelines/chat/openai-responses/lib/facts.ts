import type { ChatGPTResponsesLiteRequest } from '../../../../responses-lite.ts';
import { chatgptFactsFor } from '../../../common/facts.ts';
import type { ProtocolStream, UpstreamEvent } from '@floway-dev/upstream';

export const openAIResponsesFacts = chatgptFactsFor<'openaiResponses'>().extend<
  { 'chatgpt.responsesLite.movedFields': ChatGPTResponsesLiteRequest['movedFields'] },
  { 'chatgpt.openaiResponses.stream': ProtocolStream<UpstreamEvent<'openaiResponses'>> }
>();
