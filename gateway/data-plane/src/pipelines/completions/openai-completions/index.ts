import {
  createDispatchUpstreamStage,
  createEarlyStreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRetainOnClientDisconnectStage,
  createStampResponseIdStage,
  defineHttpRoute,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  readHttpRequestStage,
  runFailoverStage,
} from '../../common/index.ts';
import {
  localApiError,
  operationErrorToOpenAIErrorEvent,
  renderOpenAIHostError,
  openaiUnsupportedUpstreamError,
} from '../../common/lib/openai-errors.ts';
import { openaiCompletionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAICompletionsResponseStage } from './stages/encode-protocol-response.ts';
import { parseOpenAICompletionsHttpStage } from './stages/parse-http.ts';
import { encodeHex } from '@floway-dev/json-shared';
import {
  compose,
  defineSpace,
  defineStep,
  required,
} from '@floway-dev/pipeline';
import {
  isOpenAICompletionsErrorEvent,
  type OpenAICompletionsPayload,
} from '@floway-dev/protocols/openai-completions';
import { protocolOpSpaces } from '@floway-dev/upstream';
import { modelSupportsTextOutput } from '@floway-dev/upstream-shared';

// Protocol-private request metadata for `stream_options.include_usage`.
const openaiStreamUsageSpace = defineSpace<{ includeUsage: boolean }, Record<never, never>>();

// For streaming requests, force `stream_options.include_usage: true` upstream
// so billing always receives the usage chunk while preserving sibling keys;
// `encode-protocol-response` strips the usage-only chunk when the client omitted it.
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
export const openaiCompletionsRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:openai-completions',
    spaces: [gatewaySpace, protocolOpSpaces.openaiCompletions, openaiStreamUsageSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      readHttpRequestStage,
      parseOpenAICompletionsHttpStage,
      ...anchors.afterParse,
      encodeOpenAICompletionsResponseStage,
      createEarlyStreamStage('openaiCompletions', {
        toErrorEvent: operationErrorToOpenAIErrorEvent,
      }),
      createStampResponseIdStage('openaiCompletions', {
        generateId: () => `cmpl-${encodeHex(crypto.getRandomValues(new Uint8Array(16)))}`,
        stampEvent: (event, id) => (isOpenAICompletionsErrorEvent(event) ? event : { ...event, id }),
        stampScalar: (result, id) => ({ ...result, id }),
      }),
      createResolveCandidatesStage({
        kind: 'generation',
        supports: candidate => candidate.model.endpoints.openaiCompletions !== undefined && modelSupportsTextOutput(candidate.model),
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /completions endpoint.`),
      }),
      ...anchors.afterRouting,
      runFailoverStage,
      ...anchors.perAttempt,
      createRetainOnClientDisconnectStage('openaiCompletions'),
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
  }),
  renderOpenAIHostError,
);
