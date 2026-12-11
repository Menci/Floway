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
import { createCopilotBuildHttpRequestStage } from './common/stages/build-http-request.ts';
import { copilotCaptureQuotaStage } from './common/stages/capture-quota.ts';
import { createCopilotSelectVariantStage } from './common/stages/select-variant.ts';
import { copilotAuthSpace } from './space.ts';
import { compose, required } from '@floway-dev/pipeline';
import type { DecisionTarget } from '@floway-dev/protocols/common';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import {
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_DECISION_REQUEST,
  UPSTREAM_REQUEST,
  upstreamSpace,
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
    name: `copilot:${PROTOCOL_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings, copilotAuthSpace],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('openaiEmbeddings'),
      copilotAuthenticateRequestStage,
      createCopilotBuildHttpRequestStage('openaiEmbeddings', ({ model, payload }) => ({
        path: '/embeddings',
        method: 'POST',
        body: { kind: 'json', value: { ...copilotOpenAIEmbeddingsBody(payload), model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiEmbeddings'),
      copilotCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Copilot image endpoints advertise and serve `/v1/...` paths exclusively.
  openaiImagesGenerations: compose({
    name: `copilot:${PROTOCOL_OPS.openaiImagesGenerations.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesGenerations, copilotAuthSpace],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('openaiImagesGenerations'),
      copilotAuthenticateRequestStage,
      createCopilotBuildHttpRequestStage('openaiImagesGenerations', ({ model, payload }) => ({
        path: '/v1/images/generations',
        method: 'POST',
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      copilotCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesEdits: compose({
    name: `copilot:${PROTOCOL_OPS.openaiImagesEdits.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesEdits, copilotAuthSpace],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('openaiImagesEdits'),
      copilotAuthenticateRequestStage,
      createCopilotBuildHttpRequestStage('openaiImagesEdits', ({ model, payload }) => ({
        // `serializeOpenAIImagesEditsRequest` yields multipart when every
        // source is an upload or inlined data URL, and JSON references
        // otherwise. Copilot accepts both encodings and relays its own
        // `400 external image URLs are not supported` verdict for remote URLs.
        path: '/v1/images/edits',
        method: 'POST',
        body: serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId),
      })),
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      copilotCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Copilot serves decision models at the path each model advertises in
  // `supported_endpoints` (`/v1/systemone` or `/v1/decisions`), forwarding the
  // body in that model's declared dialect.
  decision: compose({
    name: `copilot:${PROTOCOL_OPS.decision.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.decision, copilotAuthSpace],
    request: UPSTREAM_DECISION_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createCopilotSelectVariantStage('decision'),
      copilotAuthenticateRequestStage,
      createCopilotBuildHttpRequestStage(
        'decision',
        ({ model, payload, decisionTarget }) => ({
          path: decisionTarget.path ?? DEFAULT_DECISION_PATHS[decisionTarget.protocol],
          method: 'POST',
          body: { kind: 'json', value: serializeDecisionRequest(decisionTarget.protocol, model.upstreamModelId, payload) },
        }),
        { needs: { decisionTarget: required<DecisionTarget>() } },
      ),
      createDecodeProtocolResponseStage('decision'),
      copilotCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
