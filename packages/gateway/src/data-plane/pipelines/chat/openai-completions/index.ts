import { openaiCompletionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAICompletionsHttpStage } from './stages/encode-http.ts';
import { parseOpenAICompletionsHttpStage } from './stages/parse-http.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  openaiPanicResponse,
  openaiUnsupportedUpstreamError,
  protocolError,
  runFailoverStage,
} from '../../common/index.ts';
import { openaiStreamUsageSpace } from '../common/index.ts';
import { compile, compose, defineStep, required } from '@floway-dev/pipeline';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import {
  isOpenAICompletionsErrorEvent,
  type OpenAICompletionsPayload,
} from '@floway-dev/protocols/openai-completions';
import { protocolOpSpaces } from '@floway-dev/upstream';

// For streaming requests, force `stream_options.include_usage: true` upstream
// so billing always receives the usage chunk while preserving sibling keys;
// `encode-http` strips the usage-only chunk when the client omitted it.
const forceOpenAICompletionsStreamUsageStage = defineStep({
  name: 'gateway:openai-completions:force-stream-usage',
  request: {
    needs: {
      includeUsage: required<boolean>(),
      payload: required<OpenAICompletionsPayload>(),
    },
    consumes: ['includeUsage'],
    provides: {
      payload: required<OpenAICompletionsPayload>(),
    },
  },
  execute: async (req, scope) => {
    const { includeUsage, ...rest } = req;
    if (rest.payload.stream !== true || includeUsage) {
      return await scope.next(rest);
    }
    const streamOptions = rest.payload.stream_options as Record<string, unknown> | null | undefined;
    return await scope.next({
      ...rest,
      payload: {
        ...rest.payload,
        stream_options: { ...(streamOptions ?? {}), include_usage: true },
      },
    });
  },
});

// OpenAI Completions is never a cross-protocol translation target, so its
// pipeline dispatches directly to the upstream without target routing.
export const createOpenAICompletionsEntry = () => ({
  entry: compile(compose({
    name: 'gateway:openai-completions',
    spaces: [gatewaySpace, protocolOpSpaces.openaiCompletions, openaiStreamUsageSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAICompletionsHttpStage,
      encodeOpenAICompletionsHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => candidate.model.endpoints.openaiCompletions !== undefined,
        missingModelError: modelId =>
          protocolError(404, openaiErrorBody(`Model ${modelId} is not available on any configured upstream.`)),
        unsupportedModelError: modelId =>
          protocolError(400, openaiErrorBody(`Model ${modelId} does not support the /completions endpoint.`)),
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
  panicResponse: openaiPanicResponse,
});
