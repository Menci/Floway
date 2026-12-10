import {
  openaiCompletionsMissingModelError,
  openaiCompletionsPanicResponse,
  openaiCompletionsUnsupportedModelError,
} from './lib/encode-http.ts';
import { openaiCompletionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAICompletionsHttpStage } from './stages/encode-http.ts';
import { parseOpenAICompletionsHttpStage } from './stages/parse-http.ts';
import {
  buildUpstreamTargetsForOp,
  completionsDeliverySpace,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  enterCoreStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayBodySpace,
  gatewayCandidatesSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpSpace,
  modelRoutedSpace,
  outboundHttpHeadSpace,
  runFailoverStage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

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
  const core = compose({
    name: 'gateway:openai-completions:core',
    spaces: [gatewayBodySpace, modelRoutedSpace, gatewayCandidatesSpace, protocolOpSpaces.openaiCompletions],
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => candidate.model.endpoints.openaiCompletions !== undefined,
        missingModelError: openaiCompletionsMissingModelError,
        unsupportedModelError: openaiCompletionsUnsupportedModelError,
      }),
      runFailoverStage,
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

  const pipeline = compose({
    name: 'gateway:openai-completions:http',
    spaces: [
      inboundHttpSpace,
      outboundHttpHeadSpace,
      modelRoutedSpace,
      completionsDeliverySpace,
      protocolOpSpaces.openaiCompletions,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAICompletionsHttpStage,
      encodeOpenAICompletionsHttpStage,
      enterCoreStage.to({ core }),
    ],
  });

  return {
    generate: compile(pipeline),
    panicResponse: openaiCompletionsPanicResponse,
  };
};
