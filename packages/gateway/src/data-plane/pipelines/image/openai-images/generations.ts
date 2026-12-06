import {
  createEncodeOpenAIImagesHttpStage,
  createOpenAIImagesStreamUsageAccumulator,
} from './encode-http.ts';
import { tokenUsageFromOpenAIImagesBody } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createComputeUsageStage,
  createDispatchUpstreamStage,
  createFailoverStage,
  createMeasurePerformanceStage,
  createResolveCandidatesStage,
  defineGatewayOpFacts,
  HTTP_PIPELINE_ENTRY,
  HTTP_PIPELINE_EXIT,
  localApiError,
  openaiApiErrorBytes,
  recordUsageStage,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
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
  HttpResponseFact,
  UpstreamOutcome,
  UpstreamPlugin,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();
const generationsSpace = defineGatewayOpFacts<'openaiImagesGenerations'>();

export interface OpenAIImagesGenerationsSubRequestInput {
  'http.headers': HttpHeaders;
  modelId: string;
  payload: OpenAIImagesGenerationsPayload;
}

export interface OpenAIImagesGenerationsSubRequestOutput {
  http: HttpResponseFact | null;
  outcome: UpstreamOutcome<'openaiImagesGenerations'>;
}

const parseOpenAIImagesGenerationsHttpStage = generationsSpace.defineStage({
  name: 'openaiImagesGenerations:parse-http',
  needs: {
    'http.url': required,
    'http.method': required,
    'http.body': required,
  },
  through: {
    request: {
      consumes: ['http.url', 'http.method', 'http.body'],
      provides: {
        modelId: required,
        payload: required,
      },
    },
  },
  returns: {
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (facts, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = facts;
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

const encodeOpenAIImagesGenerationsHttpStage = createEncodeOpenAIImagesHttpStage<'openaiImagesGenerations'>({
  name: 'openaiImagesGenerations:encode-http',
});

const createGenerationsCoreStages = () => [
  createResolveCandidatesStage<'openaiImagesGenerations'>({
    name: 'openaiImagesGenerations:resolve-candidates',
    kind: 'image',
    supports: candidate => candidate.model.endpoints.openaiImagesGenerations !== undefined,
    missingModelError: modelId =>
      localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
    unsupportedModelError: modelId =>
      localApiError(400, `Model ${modelId} does not support the /images/generations endpoint.`),
  }),
  createFailoverStage<'openaiImagesGenerations'>({ name: 'openaiImagesGenerations:failover' }),
  recordUsageStage,
  createMeasurePerformanceStage<'openaiImagesGenerations'>({
    name: 'openaiImagesGenerations:measure-performance',
    operation: 'image_generation',
    isInBandError: item => isOpenAIImagesErrorEvent(item.event),
  }),
  createComputeUsageStage<'openaiImagesGenerations'>({
    name: 'openaiImagesGenerations:compute-usage',
    extractFromResult: (result, ctx) => [
      usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIImagesBody(result)),
    ],
    createStreamAccumulator: createOpenAIImagesStreamUsageAccumulator,
  }),
] as const;

export const createOpenAIImagesGenerationsSubRequestEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<OpenAIImagesGenerationsSubRequestInput, OpenAIImagesGenerationsSubRequestOutput, GatewayServices> =>
  compile(generationsSpace.compose('gateway:openai-images-generations:sub-request', {
    entry: {
      'http.headers': required,
      modelId: required,
      payload: required,
    },
    exit: {
      http: required,
      outcome: required,
    },
    stages: [...createGenerationsCoreStages()],
    tail: createDispatchUpstreamStage('openaiImagesGenerations', {
      name: 'openaiImagesGenerations:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(plugins, 'openaiImagesGenerations'),
  }));

export const createOpenAIImagesGenerationsEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices> =>
  compile(generationsSpace.compose('gateway:openai-images-generations', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      parseOpenAIImagesGenerationsHttpStage,
      encodeOpenAIImagesGenerationsHttpStage,
      ...createGenerationsCoreStages(),
    ],
    tail: createDispatchUpstreamStage('openaiImagesGenerations', {
      name: 'openaiImagesGenerations:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(plugins, 'openaiImagesGenerations'),
  }));
