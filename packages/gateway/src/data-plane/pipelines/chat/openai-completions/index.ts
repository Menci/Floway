import { openaiCompletionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAICompletionsHttpStage } from './stages/encode-http.ts';
import { forceOpenAICompletionsStreamUsageStage } from './stages/force-stream-usage.ts';
import { parseOpenAICompletionsHttpStage } from './stages/parse-http.ts';
import { toInternalDebugError } from '../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../shared/openai-errors.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  jsonErrorHttpResponse,
  openaiUnsupportedUpstreamError,
  protocolErrorResponse,
  runFailoverStage,
  type InboundHttpResponse,
} from '../../common/index.ts';
import { compile, compose } from '@floway-dev/pipeline';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';
import { protocolOpSpaces, type OperationErrorResponse } from '@floway-dev/upstream';

const openaiCompletionsGatewayError = (
  status: number,
  message: string,
): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(status, { error: { message, type: 'invalid_request_error' } });

const openaiCompletionsPanicResponse = (error: unknown): InboundHttpResponse =>
  jsonErrorHttpResponse(502, openaiInternalErrorPayload(toInternalDebugError(error)));

// OpenAI Completions is never a cross-protocol translation target, so its
// pipeline dispatches directly to the upstream without target routing.
export const createOpenAICompletionsEntries = () => ({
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
        missingModelError: modelId =>
          openaiCompletionsGatewayError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          openaiCompletionsGatewayError(400, `Model ${modelId} does not support the /completions endpoint.`),
      }),
      runFailoverStage,
      createRecordMeteringStage('openaiCompletions', {
        operation: 'text_completion',
        isInBandError: isOpenAICompletionsErrorEvent,
        usage: openaiCompletionsUsageOptions,
      }),
      forceOpenAICompletionsStreamUsageStage,
      createDispatchUpstreamStage('openaiCompletions', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiCompletions'),
      }),
    ],
  })),
  panicResponse: openaiCompletionsPanicResponse,
});
