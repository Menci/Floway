import {
  copilotAnthropicMessagesCountTokensPipeline,
  copilotAnthropicMessagesPipeline,
} from './chat/anthropic-messages/index.ts';
import { copilotOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/index.ts';
import {
  copilotOpenAIResponsesCompactPipeline,
  copilotOpenAIResponsesPipeline,
} from './chat/openai-responses/index.ts';
import {
  createCopilotStandardDispatchRequestStage,
  type CopilotStandardOp,
  type CopilotStandardRequest,
  type CopilotStandardRequestBuilder,
} from './common/stages/dispatch-request.ts';
import type { Space } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamPipelineMap,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const copilotOpenAIEmbeddingsBody = (body: OpenAIEmbeddingsPayload): OpenAIEmbeddingsPayload => {
  if (typeof body.input !== 'string') return body;

  // OpenAI-compatible clients may send scalar string input, but Copilot's
  // upstream /embeddings endpoint returns 400 unless text input is wrapped as
  // an array.
  // References:
  // https://platform.openai.com/docs/api-reference/embeddings/create
  // https://github.com/ericc-ch/copilot-api/blob/0ea08febdd7e3e055b03dd298bf57e669500b5c1/src/services/copilot/create-embeddings.ts#L19-L21
  // https://github.com/BerriAI/litellm/blob/c8fb77f119ad69a80f5fde088efd3a1aa77f458b/litellm/proxy/proxy_server.py#L7826-L7839
  return { ...body, input: [body.input] };
};

const createStandardCopilotPipeline = <Op extends CopilotStandardOp>(
  op: Op,
  buildRequest: CopilotStandardRequestBuilder<Op>,
) =>
  (upstreamOpSpaces[op] as unknown as Space<
    CopilotStandardRequest<Op>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).compose(`copilot:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCopilotStandardDispatchRequestStage(op, buildRequest),
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

export const copilotPipelines = {
  openaiChatCompletions: copilotOpenAIChatCompletionsPipeline,
  openaiResponses: copilotOpenAIResponsesPipeline,
  openaiResponsesCompact: copilotOpenAIResponsesCompactPipeline,
  anthropicMessages: copilotAnthropicMessagesPipeline,
  anthropicMessagesCountTokens: copilotAnthropicMessagesCountTokensPipeline,

  openaiEmbeddings: createStandardCopilotPipeline('openaiEmbeddings', ({ payload, rawModelId }) => ({
    path: '/embeddings',
    body: { kind: 'json', value: { ...copilotOpenAIEmbeddingsBody(payload), model: rawModelId } },
  })),

  // The image endpoints advertise `/v1/...` paths and only answer there: the
  // unprefixed `/images/edits` returns a bare `404 page not found`.
  openaiImagesGenerations: createStandardCopilotPipeline('openaiImagesGenerations', ({ payload, rawModelId }) => ({
    path: '/v1/images/generations',
    body: { kind: 'json', value: { ...payload, model: rawModelId } },
  })),

  openaiImagesEdits: createStandardCopilotPipeline('openaiImagesEdits', ({ payload, rawModelId }) => ({
    // `serializeOpenAIImagesEditsRequest` yields multipart when every source
    // is an upload or an inlined data URL, and JSON references otherwise.
    // Copilot accepts both encodings. A `reference` source carrying a remote
    // URL is the one shape it refuses with
    // `400 external image URLs are not supported`; that response is relayed
    // to the caller unchanged rather than pre-empted here.
    path: '/v1/images/edits',
    body: serializeOpenAIImagesEditsRequest(payload, rawModelId),
  })),

  // Copilot serves decision models at the path each one advertises in
  // `supported_endpoints` — `/v1/systemone` or `/v1/decisions` — and the body is
  // forwarded in that model's own dialect, unchanged.
  decision: createStandardCopilotPipeline('decision', ({ model, payload, rawModelId }) => {
    const target = model.decisionTarget;
    if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
    return {
      path: target.path ?? DEFAULT_DECISION_PATHS[target.protocol],
      body: { kind: 'json', value: serializeDecisionRequest(target.protocol, rawModelId, payload) },
    };
  }),
} satisfies UpstreamPipelineMap;
