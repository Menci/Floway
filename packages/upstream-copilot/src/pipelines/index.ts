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
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import {
  createDecodeProtocolResponseStage,
  createPrepareRequestStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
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

  openaiEmbeddings: upstreamOpSpaces.openaiEmbeddings.compose('copilot:openai-embeddings', {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('openaiEmbeddings'),
      createPrepareRequestStage('openaiEmbeddings', {
        name: 'copilot:openai-embeddings:prepare-request',
        prepare: ({ model, payload }) => ({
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
  openaiImagesGenerations: upstreamOpSpaces.openaiImagesGenerations.compose('copilot:openai-images-generations', {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('openaiImagesGenerations'),
      createPrepareRequestStage('openaiImagesGenerations', {
        name: 'copilot:openai-images-generations:prepare-request',
        prepare: ({ model, payload }) => ({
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

  openaiImagesEdits: upstreamOpSpaces.openaiImagesEdits.compose('copilot:openai-images-edits', {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('openaiImagesEdits'),
      createPrepareRequestStage('openaiImagesEdits', {
        name: 'copilot:openai-images-edits:prepare-request',
        prepare: ({ model, payload }) => ({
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
  decision: upstreamOpSpaces.decision.compose('copilot:decision', {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('decision'),
      createPrepareRequestStage('decision', {
        name: 'copilot:decision:prepare-request',
        prepare: ({ model, payload }) => {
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
