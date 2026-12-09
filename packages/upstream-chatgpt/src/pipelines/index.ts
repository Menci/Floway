import { chatgptOpenAIResponsesCompactDispatchRequestStage } from './chat/openai-responses/compact/stages/dispatch-request.ts';
import { chatgptOpenAIResponsesDispatchRequestStage } from './chat/openai-responses/stages/dispatch-request.ts';
import { createChatGPTEnsureSseContentTypeStage } from './chat/openai-responses/stages/ensure-sse-content-type.ts';
import { chatgptOpenAIImagesEditsDispatchRequestStage } from './image/openai-images/edits/stages/dispatch-request.ts';
import { chatgptOpenAIImagesGenerationsDispatchRequestStage } from './image/openai-images/generations/stages/dispatch-request.ts';
import { chatgptAlphaSearchDispatchRequestStage } from './search/alpha-search/stages/dispatch-request.ts';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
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
      createDecodeProtocolResponseStage('openaiResponses'),
      createReadHttpResponseStage(),
      createChatGPTEnsureSseContentTypeStage(),
      createSendHttpStage(),
    ],
  }),
  openaiResponsesCompact: upstreamOpSpaces.openaiResponsesCompact.compose('chatgpt:openai-responses-compact', {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      chatgptOpenAIResponsesCompactDispatchRequestStage,
      createDecodeProtocolResponseStage('openaiResponsesCompact'),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  }),
  alphaSearch: upstreamOpSpaces.alphaSearch.compose('chatgpt:alpha-search', {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      chatgptAlphaSearchDispatchRequestStage,
      createDecodeProtocolResponseStage('alphaSearch'),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  }),
  openaiImagesGenerations: upstreamOpSpaces.openaiImagesGenerations.compose('chatgpt:openai-images-generations', {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      chatgptOpenAIImagesGenerationsDispatchRequestStage,
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  }),
  openaiImagesEdits: upstreamOpSpaces.openaiImagesEdits.compose('chatgpt:openai-images-edits', {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      chatgptOpenAIImagesEditsDispatchRequestStage,
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  }),
} satisfies UpstreamPipelineMap;
