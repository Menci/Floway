import { parseOpenAIImagesGenerationsHttpStage } from './generations/stages/parse-http.ts';
import { createEncodeOpenAIImagesHttpStage } from './stages/encode-http.ts';
import { createOpenAIImagesStreamUsageAccumulator } from './usage.ts';
import { tokenUsageFromOpenAIImagesBody } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterCoreStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunFailoverStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  localApiError,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  compile,
  type CompiledPipeline,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIImagesErrorEvent,
  type OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import type {
  HttpResponseHead,
  ProtocolError,
  UpstreamPlugin,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export interface OpenAIImagesGenerationsSubRequestInput {
  'inbound.headers': HttpHeaders;
  modelId: string;
  payload: OpenAIImagesGenerationsPayload;
}

export interface OpenAIImagesGenerationsSubRequestOutput {
  'http.head': HttpResponseHead | null;
  response: Result<UpstreamProtocolResponse<'openaiImagesGenerations'>, ProtocolError>;
}

const encodeOpenAIImagesGenerationsHttpStage = createEncodeOpenAIImagesHttpStage('openaiImagesGenerations');

const createGenerationsCorePipeline = (
  name: string,
  plugins: readonly UpstreamPlugin[],
) =>
  gatewayCoreSpaces.openaiImagesGenerations.compose(name, {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiImagesGenerations', {
        kind: 'image',
        supports: candidate => candidate.model.endpoints.openaiImagesGenerations !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /images/generations endpoint.`),
      }),
      createRunFailoverStage('openaiImagesGenerations'),
      createRecordMeteringStage('openaiImagesGenerations', {
        operation: 'image_generation',
        isInBandError: item => isOpenAIImagesErrorEvent(item.event),
        usage: {
          extractFromResult: (result, ctx) => [
            usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIImagesBody(result)),
          ],
          createStreamAccumulator: createOpenAIImagesStreamUsageAccumulator,
        },
      }),
      createDispatchUpstreamStage('openaiImagesGenerations', {
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'openaiImagesGenerations')),
    ],
  });

export const createOpenAIImagesGenerationsSubRequestEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<OpenAIImagesGenerationsSubRequestInput, OpenAIImagesGenerationsSubRequestOutput, GatewayServices> =>
  compile(createGenerationsCorePipeline('gateway:openai-images-generations:sub-request', plugins));

export const createOpenAIImagesGenerationsEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const core = createGenerationsCorePipeline('gateway:openai-images-generations:core', plugins);
  return compile(gatewayHttpSpaces.openaiImagesGenerations.compose('gateway:openai-images-generations:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIImagesGenerationsHttpStage,
      encodeOpenAIImagesGenerationsHttpStage,
      createEnterCoreStage('openaiImagesGenerations').to({ core }),
    ],
  }));
};
