import {
  openaiCompletionsMissingModelError,
  openaiCompletionsPanicResponse,
  openaiCompletionsUnsupportedModelError,
} from './lib/encode-http.ts';
import { openaiCompletionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAICompletionsHttpStage } from './stages/encode-http.ts';
import { forceOpenAICompletionsStreamUsageStage } from './stages/force-stream-usage.ts';
import { parseOpenAICompletionsHttpStage } from './stages/parse-http.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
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

// OpenAI Completions is never a cross-protocol translation target, so its
// pipeline dispatches directly without a peer-body router.
export const createOpenAICompletionsEntries = (
  deps: CreateOpenAICompletionsEntriesDeps,
): OpenAICompletionsEntries => ({
  generate: compile(compose({
    name: 'gateway:openai-completions',
    spaces: [gatewaySpace, protocolOpSpaces.openaiCompletions],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAICompletionsHttpStage,
      encodeOpenAICompletionsHttpStage,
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
      forceOpenAICompletionsStreamUsageStage,
      createDispatchUpstreamStage('openaiCompletions').to(
        buildUpstreamTargetsForOp(deps.plugins, 'openaiCompletions'),
      ),
    ],
  })),
  panicResponse: openaiCompletionsPanicResponse,
});
