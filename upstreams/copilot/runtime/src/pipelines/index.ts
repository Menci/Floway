import type { CopilotTokenEntry } from '../state.ts';
import {
  copilotAnthropicMessagesCountTokensPipeline,
  copilotAnthropicMessagesPipeline,
} from './chat/anthropic-messages/index.ts';
import { copilotOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/index.ts';
import { copilotOpenAIResponsesPipeline } from './chat/openai-responses/index.ts';
import {
  copilotAuthenticateRequestStage,
  copilotAuthSpace,
} from './common/stages/authenticate-request.ts';
import { createCopilotBuildHttpRequestStage, type CopilotHttpRequestSpec } from './common/stages/build-http-request.ts';
import { copilotCaptureQuotaStage } from './common/stages/capture-quota.ts';
import { createCopilotSelectVariantStage, type CopilotStandardOp } from './common/stages/select-variant.ts';
import { compose, type Pipeline, type Result, type Space, type SpaceStep } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS } from '@floway-dev/protocols/decision';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { serializeDecisionRequest } from '@floway-dev/translate/decision';
import {
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  requireDecisionTarget,
  sendHttpStage,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type OperationError,
  type OperationOk,
  type OperationResponse,
  type ProtocolOpMap,
  type UpstreamModel,
  type UpstreamPipelineMap,
  type UpstreamServices,
  type UpstreamSnapshot,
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

type ClosedCopilotPipeline<Op extends CopilotStandardOp> = Pipeline<
  { upstream: UpstreamSnapshot; model: UpstreamModel } & ProtocolOpMap[Op]['request'],
  OperationResponse<Op>,
  UpstreamServices
>;

type AnyOperationResult = Result<OperationOk<unknown>, OperationError<unknown>>;

type ErasedOpSpace = Space<
  { payload: unknown },
  { response: AnyOperationResult }
>;

type AnyOpStep = SpaceStep<
  { payload: unknown; 'copilot.auth': CopilotTokenEntry },
  { response: AnyOperationResult },
  UpstreamServices
>;

const opStep = (step: unknown): AnyOpStep => step as AnyOpStep;

const composeCopilotStandardPipeline = <Op extends CopilotStandardOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>) => CopilotHttpRequestSpec,
): ClosedCopilotPipeline<Op> =>
  compose({
    name: `copilot:${PROTOCOL_OPS[op].slug}`,
    spaces: [upstreamSpace, protocolOpSpaces[op] as unknown as ErasedOpSpace, copilotAuthSpace],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createCopilotSelectVariantStage(op),
      copilotAuthenticateRequestStage,
      opStep(createCopilotBuildHttpRequestStage(op, build)),
      copilotCaptureQuotaStage,
      opStep(createDecodeProtocolResponseStage(op)),
      sendHttpStage,
    ],
  }) as unknown as ClosedCopilotPipeline<Op>;

export const copilotPipelines = {
  openaiChatCompletions: copilotOpenAIChatCompletionsPipeline,
  openaiResponses: copilotOpenAIResponsesPipeline,
  anthropicMessages: copilotAnthropicMessagesPipeline,
  anthropicMessagesCountTokens: copilotAnthropicMessagesCountTokensPipeline,

  openaiEmbeddings: composeCopilotStandardPipeline('openaiEmbeddings', ({ model, payload }) => ({
    path: '/embeddings',
    method: 'POST',
    body: { kind: 'json', value: { ...copilotOpenAIEmbeddingsBody(payload), model: model.upstreamModelId } },
  })),

  // Copilot image endpoints advertise and serve `/v1/...` paths exclusively.
  openaiImagesGenerations: composeCopilotStandardPipeline('openaiImagesGenerations', ({ model, payload }) => ({
    path: '/v1/images/generations',
    method: 'POST',
    body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
  })),

  // `serializeOpenAIImagesEditsRequest` yields multipart when every
  // source is an upload or inlined data URL, and JSON references
  // otherwise. Copilot accepts both encodings and relays its own
  // `400 external image URLs are not supported` verdict for remote URLs.
  openaiImagesEdits: composeCopilotStandardPipeline('openaiImagesEdits', ({ model, payload }) => ({
    path: '/v1/images/edits',
    method: 'POST',
    body: serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId),
  })),

  // Copilot serves decision models at the path each model advertises in
  // `supported_endpoints` (`/v1/systemone` or `/v1/decisions`), forwarding the
  // body in that model's declared dialect.
  decision: composeCopilotStandardPipeline('decision', ({ model, payload }) => {
    const decisionTarget = requireDecisionTarget(model);
    return {
      path: decisionTarget.path ?? DEFAULT_DECISION_PATHS[decisionTarget.protocol],
      method: 'POST',
      body: { kind: 'json', value: serializeDecisionRequest(decisionTarget.protocol, model.upstreamModelId, payload) },
    };
  }),
} satisfies UpstreamPipelineMap;
