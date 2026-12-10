import { chatgptOpenAIResponsesCompactBuildHttpRequestStage } from './chat/openai-responses/compact/stages/build-http-request.ts';
import { CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS } from './chat/openai-responses/lib/build-http-request.ts';
import { chatgptOpenAIResponsesBuildHttpRequestStage } from './chat/openai-responses/stages/build-http-request.ts';
import { chatgptOpenAIResponsesEnsureSseContentTypeStage } from './chat/openai-responses/stages/ensure-sse-content-type.ts';
import { chatgptOpenAIResponsesProjectResponsesLiteFieldsStage } from './chat/openai-responses/stages/project-responses-lite-fields.ts';
import { chatgptOpenAIResponsesRestoreResponsesOutputStage } from './chat/openai-responses/stages/restore-responses-output.ts';
import {
  chatgptAuthenticateImageRequestStage,
  chatgptAuthenticateRequestStage,
} from './common/stages/authenticate-request.ts';
import { chatgptCaptureQuotaStage } from './common/stages/capture-quota.ts';
import { chatgptLoadAccountStage } from './common/stages/load-account.ts';
import { chatgptOpenAIImagesEditsBuildHttpRequestStage } from './image/openai-images/edits/stages/build-http-request.ts';
import { chatgptOpenAIImagesGenerationsBuildHttpRequestStage } from './image/openai-images/generations/stages/build-http-request.ts';
import { CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS } from './image/openai-images/lib/headers.ts';
import {
  CHATGPT_ALPHA_SEARCH_ALLOWED_INBOUND_HEADERS,
  chatgptAlphaSearchBuildHttpRequestStage,
} from './search/alpha-search/stages/build-http-request.ts';
import { chatgptAccountSpace } from './space.ts';
import { compose, required } from '@floway-dev/pipeline';
import {
  createDecodeProtocolResponseStage,
  createFilterInboundHeadersStage,
  inboundHttpHeadersSpace,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

export const chatgptPipelines = {
  openaiResponses: compose({
    name: `chatgpt:${UPSTREAM_OPS.openaiResponses.slug}`,
    spaces: [
      upstreamBaseSpace,
      inboundHttpHeadersSpace,
      protocolOpSpaces.openaiResponses,
      chatgptAccountSpace,
    ],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${UPSTREAM_OPS.openaiResponses.slug}:filter-inbound-headers`,
        allow: CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      chatgptOpenAIResponsesBuildHttpRequestStage,
      chatgptAuthenticateRequestStage,
      chatgptCaptureQuotaStage,
      chatgptOpenAIResponsesRestoreResponsesOutputStage,
      chatgptOpenAIResponsesProjectResponsesLiteFieldsStage,
      createDecodeProtocolResponseStage('openaiResponses'),
      readHttpResponseStage,
      chatgptOpenAIResponsesEnsureSseContentTypeStage,
      sendHttpStage,
    ],
  }),
  openaiResponsesCompact: compose({
    name: `chatgpt:${UPSTREAM_OPS.openaiResponsesCompact.slug}`,
    spaces: [
      upstreamBaseSpace,
      inboundHttpHeadersSpace,
      protocolOpSpaces.openaiResponsesCompact,
      chatgptAccountSpace,
    ],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${UPSTREAM_OPS.openaiResponsesCompact.slug}:filter-inbound-headers`,
        allow: CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      chatgptOpenAIResponsesCompactBuildHttpRequestStage,
      chatgptAuthenticateRequestStage,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('openaiResponsesCompact'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
  alphaSearch: compose({
    name: `chatgpt:${UPSTREAM_OPS.alphaSearch.slug}`,
    spaces: [
      upstreamBaseSpace,
      inboundHttpHeadersSpace,
      protocolOpSpaces.alphaSearch,
      chatgptAccountSpace,
    ],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${UPSTREAM_OPS.alphaSearch.slug}:filter-inbound-headers`,
        allow: CHATGPT_ALPHA_SEARCH_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      chatgptAlphaSearchBuildHttpRequestStage,
      chatgptAuthenticateRequestStage,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('alphaSearch'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
  openaiImagesGenerations: compose({
    name: `chatgpt:${UPSTREAM_OPS.openaiImagesGenerations.slug}`,
    spaces: [
      upstreamBaseSpace,
      inboundHttpHeadersSpace,
      protocolOpSpaces.openaiImagesGenerations,
      chatgptAccountSpace,
    ],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${UPSTREAM_OPS.openaiImagesGenerations.slug}:filter-inbound-headers`,
        allow: CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      chatgptOpenAIImagesGenerationsBuildHttpRequestStage,
      chatgptAuthenticateImageRequestStage,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
  openaiImagesEdits: compose({
    name: `chatgpt:${UPSTREAM_OPS.openaiImagesEdits.slug}`,
    spaces: [
      upstreamBaseSpace,
      inboundHttpHeadersSpace,
      protocolOpSpaces.openaiImagesEdits,
      chatgptAccountSpace,
    ],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${UPSTREAM_OPS.openaiImagesEdits.slug}:filter-inbound-headers`,
        allow: CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      chatgptOpenAIImagesEditsBuildHttpRequestStage,
      chatgptAuthenticateImageRequestStage,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
