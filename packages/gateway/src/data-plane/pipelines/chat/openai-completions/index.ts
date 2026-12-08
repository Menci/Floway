import {
  createEncodeOpenAICompletionsHttpStage,
  openaiCompletionsMissingModelError,
  openaiCompletionsPanicResponse,
  openaiCompletionsUnsupportedModelError,
  type EncodeOpenAICompletionsHttpOptions,
} from './stages/encode-http.ts';
import { parseOpenAICompletionsHttpStage } from './stages/parse-http.ts';
import { openaiCompletionsUsageOptions } from './usage.ts';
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

export { openaiCompletionsPanicResponse } from './stages/encode-http.ts';
export { tokenUsageFromOpenAICompletionsUsage } from './usage.ts';
export type { OpenAICompletionsDelivery } from '../../common/index.ts';

export interface CreateOpenAICompletionsEntriesDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly encodeOptions?: EncodeOpenAICompletionsHttpOptions;
}

export interface OpenAICompletionsEntries {
  readonly generate: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

// OpenAI Completions is never a cross-protocol translation target, so its core
// pipeline dispatches directly without a peer-body router.
export const createOpenAICompletionsEntries = (
  deps: CreateOpenAICompletionsEntriesDeps,
): OpenAICompletionsEntries => {
  const core = gatewayCoreSpaces.openaiCompletions.compose('gateway:openai-completions:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiCompletions', {
        kind: 'chat',
        supports: candidate => candidate.model.endpoints.openaiCompletions !== undefined,
        missingModelError: openaiCompletionsMissingModelError,
        unsupportedModelError: openaiCompletionsUnsupportedModelError,
      }),
      createRunFailoverStage('openaiCompletions', {
        source: 'candidates',
      }),
      createRecordMeteringStage('openaiCompletions', {
        operation: 'text_completion',
        isInBandError: isOpenAICompletionsErrorEvent,
        usage: openaiCompletionsUsageOptions,
      }),
      createDispatchUpstreamStage('openaiCompletions', {
        billable: true,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'openaiCompletions')),
    ],
  });

  const pipeline = gatewayHttpSpaces.openaiCompletions.compose('gateway:openai-completions:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAICompletionsHttpStage,
      createEncodeOpenAICompletionsHttpStage(deps.encodeOptions),
      createEnterCoreStage('openaiCompletions').to({ core }),
    ],
  });

  return {
    generate: compile(pipeline),
    panicResponse: openaiCompletionsPanicResponse,
  };
};
