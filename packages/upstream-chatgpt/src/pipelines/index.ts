import { chatgptOpenAIResponsesCompactDispatchRequestStage } from './chat/openai-responses/compact/stages/dispatch-request.ts';
import { ensureChatGPTSseContentType } from './chat/openai-responses/lib/prepare.ts';
import { chatgptOpenAIResponsesDispatchRequestStage } from './chat/openai-responses/stages/dispatch-request.ts';
import { chatgptOpenAIImagesEditsDispatchRequestStage } from './image/openai-images/edits/stages/dispatch-request.ts';
import { chatgptOpenAIImagesGenerationsDispatchRequestStage } from './image/openai-images/generations/stages/dispatch-request.ts';
import { chatgptAlphaSearchDispatchRequestStage } from './search/alpha-search/stages/dispatch-request.ts';
import {
  createSendHttpStage,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

export const chatgptPipelines = {
  openaiResponses: upstreamOpSpaces.openaiResponses.compose('chatgpt:openai-responses', {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      chatgptOpenAIResponsesDispatchRequestStage,
      createSendHttpStage('openaiResponses', {
        name: 'chatgpt:openai-responses:send-http',
        normalizeHead: ensureChatGPTSseContentType,
      }),
    ],
  }),
  openaiResponsesCompact: upstreamOpSpaces.openaiResponsesCompact.compose('chatgpt:openai-responses-compact', {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      chatgptOpenAIResponsesCompactDispatchRequestStage,
      createSendHttpStage('openaiResponsesCompact'),
    ],
  }),
  alphaSearch: upstreamOpSpaces.alphaSearch.compose('chatgpt:alpha-search', {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      chatgptAlphaSearchDispatchRequestStage,
      createSendHttpStage('alphaSearch'),
    ],
  }),
  openaiImagesGenerations: upstreamOpSpaces.openaiImagesGenerations.compose('chatgpt:openai-images-generations', {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      chatgptOpenAIImagesGenerationsDispatchRequestStage,
      createSendHttpStage('openaiImagesGenerations'),
    ],
  }),
  openaiImagesEdits: upstreamOpSpaces.openaiImagesEdits.compose('chatgpt:openai-images-edits', {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      chatgptOpenAIImagesEditsDispatchRequestStage,
      createSendHttpStage('openaiImagesEdits'),
    ],
  }),
} satisfies UpstreamPipelineMap;
