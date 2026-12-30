import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createRetainOnClientDisconnectStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
} from '../../common/index.ts';
import {
  CHAT_TARGET_REQUEST,
  createEnforceStreamCompletenessStage,
  isGeminiGenerateContentFirstOutputToken,
} from '../common/index.ts';
import { geminiGenerateContentGatewayError } from './lib/errors.ts';
import {
  createGeminiGenerateContentStreamCompletenessTracker,
  geminiGenerateContentUsageOptions,
} from './lib/usage.ts';
import { shapeGeminiGenerateContentRequestStage } from './stages/shape-request.ts';
import { compose } from '@floway-dev/pipeline';
import {
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  geminiGenerateContentWantsImageOutput,
  hasGeminiGenerateContentInlineInputImages,
  isGeminiGenerateContentErrorEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const geminiGenerateContentTarget = compose({
  name: 'gateway:gemini-generate-content:target',
  spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent],
  request: CHAT_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    createRetainOnClientDisconnectStage('geminiGenerateContent'),
    createRecordMeteringStage('geminiGenerateContent', {
      operation: req => {
        if (!geminiGenerateContentWantsImageOutput(req.payload)) return 'chat';
        return hasGeminiGenerateContentInlineInputImages(req.payload) ? 'image_edit' : 'image_generation';
      },
      measureStreamingTiming: req => !geminiGenerateContentWantsImageOutput(req.payload),
      isFirstOutputToken: isGeminiGenerateContentFirstOutputToken,
      isInBandError: isGeminiGenerateContentErrorEvent,
      usage: geminiGenerateContentUsageOptions,
    }),
    // Final stateless gateway shaping pass (`model.options` + `candidate.rules`);
    // place client-policy/semantic request transforms before it and keep placement
    // comments synchronized across the four chat targets.
    shapeGeminiGenerateContentRequestStage,
    createEnforceStreamCompletenessStage('geminiGenerateContent', {
      missingTerminalMessage: GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
      createTracker: createGeminiGenerateContentStreamCompletenessTracker,
    }),
    createDispatchUpstreamStage('geminiGenerateContent', {
      unsupportedUpstreamError: upstreamKind =>
        geminiGenerateContentGatewayError(
          400,
          `Upstream kind '${upstreamKind}' does not support operation 'geminiGenerateContent'.`,
        ),
    }),
  ],
});

export const geminiGenerateContentCountTokensTarget = compose({
  name: 'gateway:gemini-generate-content-count-tokens:target',
  spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContentCountTokens],
  request: CHAT_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    createRetainOnClientDisconnectStage('geminiGenerateContentCountTokens'),
    createRecordMeteringStage('geminiGenerateContentCountTokens', {
      operation: 'chat',
    }),
    // Same shaping boundary as `geminiGenerateContentTarget`; keep placement
    // comments synchronized across the four chat targets.
    shapeGeminiGenerateContentRequestStage,
    createDispatchUpstreamStage('geminiGenerateContentCountTokens', {
      unsupportedUpstreamError: upstreamKind =>
        geminiGenerateContentGatewayError(
          400,
          `Upstream kind '${upstreamKind}' does not support operation 'geminiGenerateContentCountTokens'.`,
        ),
    }),
  ],
});
