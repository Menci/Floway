import {
  createEncodeOpenAICompletionsHttpStage,
  openaiCompletionsMissingModelError,
  openaiCompletionsPanicResponse,
  openaiCompletionsSpace,
  openaiCompletionsUnsupportedModelError,
  type EncodeOpenAICompletionsHttpOptions,
} from './encode-http.ts';
import { parseOpenAICompletionsHttpStage } from './parse-http.ts';
import { openaiCompletionsUsageOptions } from './usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createFailoverStage,
  createMeteringStage,
  createResolveCandidatesStage,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export {
  openaiCompletionsPanicResponse,
  openaiCompletionsSpace,
  type OpenAICompletionsDelivery,
} from './encode-http.ts';
export { tokenUsageFromOpenAICompletionsUsage } from './usage.ts';

export interface CreateOpenAICompletionsEntriesDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly encodeOptions?: EncodeOpenAICompletionsHttpOptions;
}

export interface OpenAICompletionsEntries {
  readonly generate: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

// Flat single pipeline without redundant egress indirection:
// OpenAI Completions is never a cross-protocol translation target.
export const createOpenAICompletionsEntries = (
  deps: CreateOpenAICompletionsEntriesDeps,
): OpenAICompletionsEntries => {
  const pipeline = openaiCompletionsSpace.compose('gateway:openai-completions', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAICompletionsHttpStage,
      createEncodeOpenAICompletionsHttpStage(deps.encodeOptions),
      createResolveCandidatesStage<'openaiCompletions'>({
        name: 'openai-completions:resolve-candidates',
        kind: 'chat',
        supports: candidate => candidate.model.endpoints.openaiCompletions !== undefined,
        missingModelError: openaiCompletionsMissingModelError,
        unsupportedModelError: openaiCompletionsUnsupportedModelError,
      }),
      createFailoverStage<'openaiCompletions'>({
        name: 'openai-completions:failover',
        source: 'candidates',
      }),
      createMeteringStage<'openaiCompletions'>({
        name: 'openai-completions:metering',
        operation: 'text_completion',
        isInBandError: isOpenAICompletionsErrorEvent,
        usage: openaiCompletionsUsageOptions,
      }),
      createDispatchUpstreamStage('openaiCompletions', {
        name: 'openai-completions:dispatch-upstream',
        billable: true,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'openaiCompletions')),
    ],
  });

  return {
    generate: compile(pipeline),
    panicResponse: openaiCompletionsPanicResponse,
  };
};
