import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createRetainOnClientDisconnectStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
} from '../../common/index.ts';
import {
  CHAT_ANTHROPIC_TARGET_REQUEST,
  createEnforceStreamCompletenessStage,
  isAnthropicMessagesFirstOutputToken,
} from '../common/index.ts';
import { anthropicMessagesGatewayError } from './lib/errors.ts';
import {
  anthropicMessagesUsageOptions,
  createAnthropicMessagesStreamCompletenessTracker,
} from './lib/usage.ts';
import { overrideAnthropicMessagesCacheTtlStage } from './stages/override-cache-ttl.ts';
import { shapeAnthropicMessagesRequestStage } from './stages/shape-request.ts';
import {
  shimAnthropicMessagesCountTokensTopLevelUnionToolSchemaStage,
  shimAnthropicMessagesTopLevelUnionToolSchemaStage,
} from './stages/shim-top-level-union-tool-schema.ts';
import { compose } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  isAnthropicMessagesErrorEvent,
} from '@floway-dev/protocols/anthropic-messages';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const anthropicMessagesTarget = compose({
  name: 'gateway:anthropic-messages:target',
  spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
  request: CHAT_ANTHROPIC_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    shimAnthropicMessagesTopLevelUnionToolSchemaStage,
    createRetainOnClientDisconnectStage('anthropicMessages'),
    createRecordMeteringStage('anthropicMessages', {
      operation: 'chat',
      isFirstOutputToken: isAnthropicMessagesFirstOutputToken,
      isInBandError: isAnthropicMessagesErrorEvent,
      usage: anthropicMessagesUsageOptions,
    }),
    // Policy overrides run before `shapeAnthropicMessagesRequestStage` so stateless
    // `model.options` and `candidate.rules` remain the final gateway shaping
    // pass; keep shape placement comments synchronized across the four chat targets.
    overrideAnthropicMessagesCacheTtlStage,
    shapeAnthropicMessagesRequestStage,
    createEnforceStreamCompletenessStage('anthropicMessages', {
      missingTerminalMessage: ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
      createTracker: createAnthropicMessagesStreamCompletenessTracker,
    }),
    createDispatchUpstreamStage('anthropicMessages', {
      unsupportedUpstreamError: upstreamKind =>
        anthropicMessagesGatewayError(
          400,
          'invalid_request_error',
          `Upstream kind '${upstreamKind}' does not support operation 'anthropicMessages'.`,
        ),
    }),
  ],
});

export const anthropicMessagesCountTokensTarget = compose({
  name: 'gateway:anthropic-messages-count-tokens:target',
  spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
  request: CHAT_ANTHROPIC_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    shimAnthropicMessagesCountTokensTopLevelUnionToolSchemaStage,
    createRetainOnClientDisconnectStage('anthropicMessagesCountTokens'),
    createRecordMeteringStage('anthropicMessagesCountTokens', {
      operation: 'chat',
    }),
    // Same policy-before-shape order as `anthropicMessagesTarget`; keep shape
    // placement comments synchronized across the four chat targets.
    overrideAnthropicMessagesCacheTtlStage,
    shapeAnthropicMessagesRequestStage,
    createDispatchUpstreamStage('anthropicMessagesCountTokens', {
      unsupportedUpstreamError: upstreamKind =>
        anthropicMessagesGatewayError(
          400,
          'invalid_request_error',
          `Upstream kind '${upstreamKind}' does not support operation 'anthropicMessagesCountTokens'.`,
        ),
    }),
  ],
});
