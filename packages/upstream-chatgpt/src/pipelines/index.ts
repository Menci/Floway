import { chatgptResponsesOpSpaces } from './chat/openai-responses/space.ts';
import { createBuildChatGPTResponsesHttpRequestStage } from './chat/openai-responses/stages/build-http-request.ts';
import { ensureChatGPTSseContentTypeStage } from './chat/openai-responses/stages/ensure-sse-content-type.ts';
import { restoreChatGPTResponsesStreamStage } from './chat/openai-responses/stages/restore-response-stream.ts';
import { createShapeChatGPTResponsesRequestStage } from './chat/openai-responses/stages/shape-request.ts';
import { createChatGPTAuthenticateAndRetryStage } from './common/stages/authenticate-and-retry.ts';
import {
  createBuildChatGPTImagesHttpRequestStage,
  type ChatGPTImagesOp,
} from './image/openai-images/stages/build-http-request.ts';
import { buildChatGPTAlphaSearchHttpRequestStage } from './search/alpha-search/stages/build-http-request.ts';
import {
  createFilterHeadersStage,
  decodeProtocolResponseStages,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamOpSpace,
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
  chatgptResponsesOpSpaces.openaiResponses.compose('chatgpt:openai-responses', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterHeadersStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openai-responses:filter-headers'),
      createShapeChatGPTResponsesRequestStage('openaiResponses'),
      createBuildChatGPTResponsesHttpRequestStage('openaiResponses'),
      restoreChatGPTResponsesStreamStage,
      createChatGPTAuthenticateAndRetryStage('openaiResponses', { quotaPolicy: 'always' }),
      decodeProtocolResponseStages.openaiResponses,
      readHttpResponseStage,
      ensureChatGPTSseContentTypeStage,
      sendHttpStage,
    ],
  });

const createOpenAIResponsesCompactPipeline = (): UpstreamPipeline<'openaiResponsesCompact', UpstreamServices> =>
  chatgptResponsesOpSpaces.openaiResponsesCompact.compose('chatgpt:openai-responses-compact', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterHeadersStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openai-responses-compact:filter-headers'),
      createShapeChatGPTResponsesRequestStage('openaiResponsesCompact'),
      createBuildChatGPTResponsesHttpRequestStage('openaiResponsesCompact'),
      createChatGPTAuthenticateAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      decodeProtocolResponseStages.openaiResponsesCompact,
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

const createAlphaSearchPipeline = (): UpstreamPipeline<'alphaSearch', UpstreamServices> =>
  upstreamOpSpaces.alphaSearch.compose('chatgpt:alpha-search', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterHeadersStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:alpha-search:filter-headers'),
      buildChatGPTAlphaSearchHttpRequestStage,
      createChatGPTAuthenticateAndRetryStage('alphaSearch', { quotaPolicy: 'always' }),
      decodeProtocolResponseStages.alphaSearch,
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

const createImagePipeline = <Op extends ChatGPTImagesOp>(
  op: Op,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  const opSlug = UPSTREAM_OP_SLUG[op];

  return space.compose(`chatgpt:${opSlug}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createFilterHeadersStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, `chatgpt:${opSlug}:filter-headers`),
      createBuildChatGPTImagesHttpRequestStage(op),
      createChatGPTAuthenticateAndRetryStage(op, { quotaPolicy: 'when-present', checkImagePlan: true }),
      decodeProtocolResponseStages[op],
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
