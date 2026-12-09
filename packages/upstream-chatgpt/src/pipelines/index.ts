import { createBuildChatGPTResponsesHttpRequestStage } from './chat/openai-responses/stages/build-http-request.ts';
import { ensureChatGPTSseContentTypeStage } from './chat/openai-responses/stages/ensure-sse-content-type.ts';
import { restoreChatGPTResponsesStreamStage } from './chat/openai-responses/stages/restore-response-stream.ts';
import { createShapeChatGPTResponsesRequestStage } from './chat/openai-responses/stages/shape-request.ts';
import { createChatGPTAuthenticateAndRetryStage } from './common/stages/authenticate-and-retry.ts';
import { loadChatGPTActiveAccountStage } from './common/stages/load-active-account.ts';
import { createBuildChatGPTImagesHttpRequestStage } from './image/openai-images/stages/build-http-request.ts';
import { buildChatGPTAlphaSearchHttpRequestStage } from './search/alpha-search/stages/build-http-request.ts';
import {
  chatgptOpSpace,
  chatgptOpSpaces,
  type ChatGPTImagesOp,
  type ChatGPTOpRequest,
} from './space.ts';
import {
  createFilterHeadersStage,
  decodeProtocolResponseStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamServices,
} from '@floway-dev/upstream';

// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/codex-api/src/requests/headers.rs#L5-L12
// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/codex-api/src/endpoint/responses.rs#L87-L96
// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/core/src/responses_metadata.rs#L255-L270
// https://github.com/openai/codex/blob/bd8fc9adb93fa5bc0a69b396bd5ac78a5ec14487/codex-rs/codex-api/src/requests/headers.rs#L5-L16
// https://github.com/openai/codex/blob/646f7c0a91b8e327d263335da68ae8ef212895ce/codex-rs/ext/image-generation/src/backend.rs#L81-L89
export const CHATGPT_INBOUND_HEADER_ALLOWLIST = [
  'originator',
  'session-id',
  'session_id',
  'thread-id',
  'x-client-request-id',
  'x-codex-image-turn-id',
  'x-codex-turn-metadata',
  'x-codex-window-id',
] as const;

const createOpenAIResponsesPipeline = (): UpstreamPipeline<'openaiResponses', UpstreamServices> =>
  chatgptOpSpaces.openaiResponses.compose('chatgpt:openai-responses', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterHeadersStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openai-responses:filter-headers'),
      loadChatGPTActiveAccountStage,
      createShapeChatGPTResponsesRequestStage('openaiResponses'),
      createBuildChatGPTResponsesHttpRequestStage('openaiResponses'),
      restoreChatGPTResponsesStreamStage,
      createChatGPTAuthenticateAndRetryStage('openaiResponses', { quotaPolicy: 'always' }),
      decodeProtocolResponseStage<'openaiResponses', ChatGPTOpRequest<'openaiResponses'>>('openaiResponses'),
      readHttpResponseStage,
      ensureChatGPTSseContentTypeStage,
      sendHttpStage,
    ],
  });

const createOpenAIResponsesCompactPipeline = (): UpstreamPipeline<'openaiResponsesCompact', UpstreamServices> =>
  chatgptOpSpaces.openaiResponsesCompact.compose('chatgpt:openai-responses-compact', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterHeadersStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openai-responses-compact:filter-headers'),
      loadChatGPTActiveAccountStage,
      createShapeChatGPTResponsesRequestStage('openaiResponsesCompact'),
      createBuildChatGPTResponsesHttpRequestStage('openaiResponsesCompact'),
      createChatGPTAuthenticateAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      decodeProtocolResponseStage<'openaiResponsesCompact', ChatGPTOpRequest<'openaiResponsesCompact'>>('openaiResponsesCompact'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

const createAlphaSearchPipeline = (): UpstreamPipeline<'alphaSearch', UpstreamServices> =>
  chatgptOpSpaces.alphaSearch.compose('chatgpt:alpha-search', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterHeadersStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:alpha-search:filter-headers'),
      loadChatGPTActiveAccountStage,
      buildChatGPTAlphaSearchHttpRequestStage,
      createChatGPTAuthenticateAndRetryStage('alphaSearch', { quotaPolicy: 'always' }),
      decodeProtocolResponseStage<'alphaSearch', ChatGPTOpRequest<'alphaSearch'>>('alphaSearch'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

const createImagePipeline = <Op extends ChatGPTImagesOp>(
  op: Op,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = chatgptOpSpace(op);
  const opSlug = UPSTREAM_OP_SLUG[op];

  return space.compose(`chatgpt:${opSlug}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterHeadersStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, `chatgpt:${opSlug}:filter-headers`),
      loadChatGPTActiveAccountStage,
      createBuildChatGPTImagesHttpRequestStage(op),
      createChatGPTAuthenticateAndRetryStage(op, { quotaPolicy: 'when-present', checkImagePlan: true }),
      decodeProtocolResponseStage<Op, ChatGPTOpRequest<Op>>(op),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });
};

export const chatgptPipelines: UpstreamPipelineMap = {
  openaiResponses: createOpenAIResponsesPipeline(),
  openaiResponsesCompact: createOpenAIResponsesCompactPipeline(),
  alphaSearch: createAlphaSearchPipeline(),
  openaiImagesGenerations: createImagePipeline('openaiImagesGenerations'),
  openaiImagesEdits: createImagePipeline('openaiImagesEdits'),
};
