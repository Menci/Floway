import { chatgptOpenAIResponsesCompactPrepareRequestStage } from './chat/openai-responses/compact/stages/prepare-request.ts';
import { CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS } from './chat/openai-responses/lib/prepare.ts';
import { chatgptEnsureSseContentTypeStage } from './chat/openai-responses/stages/ensure-sse-content-type.ts';
import { chatgptOpenAIResponsesPrepareRequestStage } from './chat/openai-responses/stages/prepare-request.ts';
import { chatgptProjectResponsesLiteFieldsStage } from './chat/openai-responses/stages/project-responses-lite-fields.ts';
import { chatgptRestoreResponsesOutputStage } from './chat/openai-responses/stages/restore-responses-output.ts';
import { chatgptAuthenticateRequestStages } from './common/stages/authenticate-request.ts';
import { chatgptCaptureQuotaStage } from './common/stages/capture-quota.ts';
import { chatgptLoadAccountStages } from './common/stages/load-account.ts';
import { chatgptOpenAIImagesEditsPrepareRequestStage } from './image/openai-images/edits/stages/prepare-request.ts';
import { chatgptOpenAIImagesGenerationsPrepareRequestStage } from './image/openai-images/generations/stages/prepare-request.ts';
import { CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS } from './image/openai-images/lib/headers.ts';
import {
  CHATGPT_ALPHA_SEARCH_ALLOWED_INBOUND_HEADERS,
  chatgptAlphaSearchPrepareRequestStage,
} from './search/alpha-search/stages/prepare-request.ts';
import { chatgptOpSpaces } from './space.ts';
import { required } from '@floway-dev/pipeline';
import {
  createDecodeProtocolResponseStage,
  createFilterInboundHeadersStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

export const chatgptPipelines = {
  openaiResponses: chatgptOpSpaces.openaiResponses.compose('chatgpt:openai-responses', {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: 'chatgpt:openai-responses:filter-inbound-headers',
        allow: CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStages.openaiResponses,
      chatgptOpenAIResponsesPrepareRequestStage,
      chatgptAuthenticateRequestStages.openaiResponses,
      chatgptCaptureQuotaStage,
      chatgptRestoreResponsesOutputStage,
      chatgptProjectResponsesLiteFieldsStage,
      createDecodeProtocolResponseStage('openaiResponses'),
      readHttpResponseStage,
      chatgptEnsureSseContentTypeStage,
      sendHttpStage,
    ],
  }),
  openaiResponsesCompact: chatgptOpSpaces.openaiResponsesCompact.compose('chatgpt:openai-responses-compact', {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: 'chatgpt:openai-responses-compact:filter-inbound-headers',
        allow: CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStages.openaiResponsesCompact,
      chatgptOpenAIResponsesCompactPrepareRequestStage,
      chatgptAuthenticateRequestStages.openaiResponsesCompact,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('openaiResponsesCompact'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
  alphaSearch: chatgptOpSpaces.alphaSearch.compose('chatgpt:alpha-search', {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: 'chatgpt:alpha-search:filter-inbound-headers',
        allow: CHATGPT_ALPHA_SEARCH_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStages.alphaSearch,
      chatgptAlphaSearchPrepareRequestStage,
      chatgptAuthenticateRequestStages.alphaSearch,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('alphaSearch'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
  openaiImagesGenerations: chatgptOpSpaces.openaiImagesGenerations.compose('chatgpt:openai-images-generations', {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: 'chatgpt:openai-images-generations:filter-inbound-headers',
        allow: CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStages.openaiImagesGenerations,
      chatgptOpenAIImagesGenerationsPrepareRequestStage,
      chatgptAuthenticateRequestStages.openaiImagesGenerations,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
  openaiImagesEdits: chatgptOpSpaces.openaiImagesEdits.compose('chatgpt:openai-images-edits', {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: 'chatgpt:openai-images-edits:filter-inbound-headers',
        allow: CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStages.openaiImagesEdits,
      chatgptOpenAIImagesEditsPrepareRequestStage,
      chatgptAuthenticateRequestStages.openaiImagesEdits,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
