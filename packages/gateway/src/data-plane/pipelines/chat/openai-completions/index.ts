import {
  createEncodeOpenAICompletionsHttpStage,
  openaiCompletionsFacts,
  openaiCompletionsMissingModelError,
  openaiCompletionsPanicResponse,
  openaiCompletionsUnsupportedModelError,
  type EncodeOpenAICompletionsHttpOptions,
} from './encode-http.ts';
import { parseOpenAICompletionsHttpStage } from './parse-http.ts';
import { openaiCompletionsComputeUsageStage } from './usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createFailoverStage,
  createMeasurePerformanceStage,
  createResolveCandidatesStage,
  HTTP_PIPELINE_ENTRY,
  HTTP_PIPELINE_EXIT,
  recordUsageStage,
  type GatewayServices,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
} from '../../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export {
  openaiCompletionsFacts,
  openaiCompletionsPanicResponse,
  type OpenAICompletionsDelivery,
} from './encode-http.ts';
export { tokenUsageFromOpenAICompletionsUsage } from './usage.ts';

export interface CreateOpenAICompletionsEntriesDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly encodeOptions?: EncodeOpenAICompletionsHttpOptions;
}

export interface OpenAICompletionsEntries {
  readonly generate: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

// Flat single pipeline without redundant egress indirection:
// OpenAI Completions is never a cross-protocol translation target.
export const createOpenAICompletionsEntries = (
  deps: CreateOpenAICompletionsEntriesDeps,
): OpenAICompletionsEntries => {
  const pipeline = openaiCompletionsFacts.compose('gateway:openai-completions', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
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
      recordUsageStage,
      createMeasurePerformanceStage<'openaiCompletions'>({
        name: 'openai-completions:measure-performance',
        operation: 'text_completion',
        isInBandError: isOpenAICompletionsErrorEvent,
      }),
      openaiCompletionsComputeUsageStage,
    ],
    tail: createDispatchUpstreamStage('openaiCompletions', {
      name: 'openai-completions:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(deps.plugins, 'openaiCompletions'),
  });

  return {
    generate: compile(pipeline),
    panicResponse: openaiCompletionsPanicResponse,
  };
};
