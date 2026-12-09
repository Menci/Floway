import type { ChatGPTActiveAccount } from './common/lib/codex-request.ts';
import { upstreamOpSpaces } from '@floway-dev/upstream';

interface ChatGPTRequestExtension {
  'chatgpt.account': ChatGPTActiveAccount;
}

export const chatgptOpSpaces = Object.freeze({
  openaiResponses: upstreamOpSpaces.openaiResponses.extend<ChatGPTRequestExtension>(),
  openaiResponsesCompact: upstreamOpSpaces.openaiResponsesCompact.extend<ChatGPTRequestExtension>(),
  alphaSearch: upstreamOpSpaces.alphaSearch.extend<ChatGPTRequestExtension>(),
  openaiImagesGenerations: upstreamOpSpaces.openaiImagesGenerations.extend<ChatGPTRequestExtension>(),
  openaiImagesEdits: upstreamOpSpaces.openaiImagesEdits.extend<ChatGPTRequestExtension>(),
});
