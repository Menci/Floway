import type { TokenUsage } from '../../../../repo/types.ts';
import { tokenUsage } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createComputeUsageStage,
  createDispatchUpstreamStage,
  createEncodeScalarHttpStage,
  createFailoverStage,
  createMeasurePerformanceStage,
  createResolveCandidatesStage,
  defineGatewayOpSpace,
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
} from '@floway-dev/pipeline';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const textDecoder = new TextDecoder();
const embeddingsSpace = defineGatewayOpSpace<'openaiEmbeddings'>();

export const tokenUsageFromOpenAIEmbeddingsBody = (body: unknown): TokenUsage | null => {
  if (!body || typeof body !== 'object') return null;
  const { usage } = body as { usage?: unknown };
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = (usage as { prompt_tokens?: unknown }).prompt_tokens;
  return typeof promptTokens === 'number' ? tokenUsage({ input: promptTokens }) : null;
};

const parseOpenAIEmbeddingsHttpStage = embeddingsSpace.defineStage({
  name: 'openaiEmbeddings:parse-http',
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
      return invalid('OpenAI Embeddings request body must be valid JSON.');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return invalid('OpenAI Embeddings request body must be an object.');
    }
    const body = parsed as Record<string, unknown>;
    if (typeof body.model !== 'string' || body.model.length === 0) {
      return invalid('OpenAI Embeddings request body must include a model string.');
    }
    const { model, ...payloadRest } = body;
    return await scope.next({
      ...rest,
      modelId: model,
      payload: payloadRest as OpenAIEmbeddingsPayload,
    });
  },
});

const encodeOpenAIEmbeddingsHttpStage = createEncodeScalarHttpStage<'openaiEmbeddings'>({
  name: 'openaiEmbeddings:encode-http',
  bodyEncoding: 'json',
});

export const createOpenAIEmbeddingsEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices> =>
  compile(embeddingsSpace.compose('gateway:openai-embeddings', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      parseOpenAIEmbeddingsHttpStage,
      encodeOpenAIEmbeddingsHttpStage,
      createResolveCandidatesStage<'openaiEmbeddings'>({
        name: 'openaiEmbeddings:resolve-candidates',
        kind: 'embedding',
        supports: candidate => candidate.model.endpoints.openaiEmbeddings !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /embeddings endpoint.`),
      }),
      createFailoverStage<'openaiEmbeddings'>({ name: 'openaiEmbeddings:failover' }),
      recordUsageStage,
      createMeasurePerformanceStage<'openaiEmbeddings'>({
        name: 'openaiEmbeddings:measure-performance',
        operation: 'embeddings',
      }),
      createComputeUsageStage<'openaiEmbeddings'>({
        name: 'openaiEmbeddings:compute-usage',
        extractFromResult: (result, ctx) => [
          usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIEmbeddingsBody(result)),
        ],
      }),
    ],
    tail: createDispatchUpstreamStage('openaiEmbeddings', {
      name: 'openaiEmbeddings:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(plugins, 'openaiEmbeddings'),
  }));
