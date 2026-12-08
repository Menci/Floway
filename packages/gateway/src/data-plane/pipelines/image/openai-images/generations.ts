import {
  createEncodeOpenAIImagesHttpStage,
  createOpenAIImagesStreamUsageAccumulator,
} from './encode-http.ts';
import { tokenUsageFromOpenAIImagesBody } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterHttpCoreStage,
  createFailoverStage,
  createMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  localApiError,
  openaiApiErrorBytes,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  compile,
  required,
  type CompiledPipeline,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  isOpenAIImagesErrorEvent,
  type OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import type {
  HttpResponseHead,
  UpstreamOutcome,
  UpstreamPlugin,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

export interface OpenAIImagesGenerationsSubRequestInput {
  'http.headers': HttpHeaders;
  modelId: string;
  payload: OpenAIImagesGenerationsPayload;
}

export interface OpenAIImagesGenerationsSubRequestOutput {
  http: HttpResponseHead | null;
  outcome: UpstreamOutcome<'openaiImagesGenerations'>;
}

const parseOpenAIImagesGenerationsHttpStage = gatewayHttpSpaces.openaiImagesGenerations.stage.step({
  name: 'openaiImagesGenerations:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.status': 400,
        'http.headers': [['content-type', 'application/json']] as [string, string][],
        'http.body': openaiApiErrorBytes(message, 'api_error'),
      };
    };

    let parsed: unknown;
    try {
      parsed = JSON.parse(textDecoder.decode(rawBody ?? new Uint8Array(0))) as unknown;
    } catch {
      return invalid('OpenAI Images Generations request body must be valid JSON.');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return invalid('OpenAI Images Generations request body must be an object.');
    }
    const body = parsed as Record<string, unknown>;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return invalid('OpenAI Images Generations request body must include a model string.');
    }
    const { model, ...payloadRest } = body;
    if (body.stream === true) {
      scope.services.dump?.setWantsStream(true);
    }
    return await scope.next({
      ...rest,
      modelId: model,
      payload: payloadRest as OpenAIImagesGenerationsPayload,
    });
  },
});

const encodeOpenAIImagesGenerationsHttpStage = createEncodeOpenAIImagesHttpStage('openaiImagesGenerations', {
  name: 'openaiImagesGenerations:encode-http',
});

const createGenerationsCorePipeline = (
  name: string,
  plugins: readonly UpstreamPlugin[],
) =>
  gatewayCoreSpaces.openaiImagesGenerations.compose(name, {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiImagesGenerations', {
        name: 'openaiImagesGenerations:resolve-candidates',
        kind: 'image',
        supports: candidate => candidate.model.endpoints.openaiImagesGenerations !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /images/generations endpoint.`),
      }),
      createFailoverStage('openaiImagesGenerations', { name: 'openaiImagesGenerations:failover' }),
      createMeteringStage('openaiImagesGenerations', {
        name: 'openaiImagesGenerations:metering',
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
        name: 'openaiImagesGenerations:dispatch-upstream',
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
  return compile(gatewayHttpSpaces.openaiImagesGenerations.compose('gateway:openai-images-generations', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIImagesGenerationsHttpStage,
      encodeOpenAIImagesGenerationsHttpStage,
      createEnterHttpCoreStage('openaiImagesGenerations').to({ core }),
    ],
  }));
};
