import { openaiCompletionsUsageOptions } from './lib/usage.ts';
import {
  encodeOpenAICompletionsHttpStage,
  openaiCompletionsMissingModelError,
  openaiCompletionsPanicResponse,
  openaiCompletionsUnsupportedModelError,
} from './stages/encode-http.ts';
import { parseOpenAICompletionsHttpStage } from './stages/parse-http.ts';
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
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export interface CreateOpenAICompletionsEntriesDeps {
  readonly plugins: readonly UpstreamPlugin[];
}

export interface OpenAICompletionsEntries {
  readonly generate: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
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
      createRunFailoverStage('openaiCompletions'),
      createRecordMeteringStage('openaiCompletions', {
        operation: 'text_completion',
        isInBandError: isOpenAICompletionsErrorEvent,
        usage: openaiCompletionsUsageOptions,
      }),
      createDispatchUpstreamStage('openaiCompletions').to(
        buildUpstreamTargetsForOp(deps.plugins, 'openaiCompletions'),
      ),
    ],
  });

  const pipeline = gatewayHttpSpaces.openaiCompletions.compose('gateway:openai-completions:http', {
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAICompletionsHttpStage,
      encodeOpenAICompletionsHttpStage,
      createEnterCoreStage('openaiCompletions').to({ core }),
    ],
  });

  return {
    generate: compile(pipeline),
    panicResponse: openaiCompletionsPanicResponse,
  };
};
