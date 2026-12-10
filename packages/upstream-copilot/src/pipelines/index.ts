import {
  copilotAnthropicMessagesCountTokensPipeline,
  copilotAnthropicMessagesPipeline,
} from './chat/anthropic-messages/index.ts';
import { copilotOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/index.ts';
import {
  copilotOpenAIResponsesCompactPipeline,
  copilotOpenAIResponsesPipeline,
} from './chat/openai-responses/index.ts';
import { copilotAuthenticateRequestStage } from './common/stages/authenticate-request.ts';
import { copilotCaptureQuotaStage } from './common/stages/capture-quota.ts';
import { createCopilotSelectVariantStage } from './common/stages/select-variant.ts';
import { compose } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import {
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

const copilotOpenAIEmbeddingsBody = (body: OpenAIEmbeddingsPayload): OpenAIEmbeddingsPayload => {
  if (typeof body.input !== 'string') return body;

  // OpenAI-compatible clients may send scalar string input, while Copilot's
  // upstream `/embeddings` endpoint expects an array of strings.
  // References:
  // https://platform.openai.com/docs/api-reference/embeddings/create
  // https://github.com/ericc-ch/copilot-api/blob/0ea08febdd7e3e055b03dd298bf57e669500b5c1/src/services/copilot/create-embeddings.ts#L19-L21
  // https://github.com/BerriAI/litellm/blob/c8fb77f119ad69a80f5fde088efd3a1aa77f458b/litellm/proxy/proxy_server.py#L7826-L7839
  return { ...body, input: [body.input] };
};

export const copilotPipelines = {
  openaiChatCompletions: copilotOpenAIChatCompletionsPipeline,
  openaiResponses: copilotOpenAIResponsesPipeline,
  openaiResponsesCompact: copilotOpenAIResponsesCompactPipeline,
  anthropicMessages: copilotAnthropicMessagesPipeline,
  anthropicMessagesCountTokens: copilotAnthropicMessagesCountTokensPipeline,

  openaiEmbeddings: compose({
    name: `copilot:${UPSTREAM_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiEmbeddings],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('openaiEmbeddings'),
      createBuildHttpRequestStage('openaiEmbeddings', {
        name: `copilot:${UPSTREAM_OPS.openaiEmbeddings.slug}:build-http-request`,
        build: ({ model, payload }) => ({
          url: '/embeddings',
          method: 'POST',
          headers: [],
          body: { kind: 'json', value: { ...copilotOpenAIEmbeddingsBody(payload), model: model.upstreamModelId } },
        }),
      }),
      createDecodeProtocolResponseStage('openaiEmbeddings'),
      copilotAuthenticateRequestStage,
      copilotCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Copilot image endpoints advertise and serve `/v1/...` paths exclusively.
  openaiImagesGenerations: compose({
    name: `copilot:${UPSTREAM_OPS.openaiImagesGenerations.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiImagesGenerations],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('openaiImagesGenerations'),
      createBuildHttpRequestStage('openaiImagesGenerations', {
        name: `copilot:${UPSTREAM_OPS.openaiImagesGenerations.slug}:build-http-request`,
        build: ({ model, payload }) => ({
          url: '/v1/images/generations',
          method: 'POST',
          headers: [],
          body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
        }),
      }),
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      copilotAuthenticateRequestStage,
      copilotCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesEdits: compose({
    name: `copilot:${UPSTREAM_OPS.openaiImagesEdits.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiImagesEdits],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('openaiImagesEdits'),
      createBuildHttpRequestStage('openaiImagesEdits', {
        name: `copilot:${UPSTREAM_OPS.openaiImagesEdits.slug}:build-http-request`,
        build: ({ model, payload }) => ({
          // `serializeOpenAIImagesEditsRequest` yields multipart when every
          // source is an upload or inlined data URL, and JSON references
          // otherwise. Copilot accepts both encodings and relays its own
          // `400 external image URLs are not supported` verdict for remote URLs.
          url: '/v1/images/edits',
          method: 'POST',
          headers: [],
          body: serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId),
        }),
      }),
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      copilotAuthenticateRequestStage,
      copilotCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Copilot serves decision models at the path each model advertises in
  // `supported_endpoints` (`/v1/systemone` or `/v1/decisions`), forwarding the
  // body in that model's declared dialect.
  decision: compose({
    name: `copilot:${UPSTREAM_OPS.decision.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.decision],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('decision'),
      createBuildHttpRequestStage('decision', {
        name: `copilot:${UPSTREAM_OPS.decision.slug}:build-http-request`,
        build: ({ model, payload }) => {
          const target = model.decisionTarget;
          if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
          return {
            url: target.path ?? DEFAULT_DECISION_PATHS[target.protocol],
            method: 'POST',
            headers: [],
            body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
          };
        },
      }),
      createDecodeProtocolResponseStage('decision'),
      copilotAuthenticateRequestStage,
      copilotCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
