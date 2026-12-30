import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createRetainOnClientDisconnectStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
} from '../../common/index.ts';
import { openaiUnsupportedUpstreamError } from '../../common/lib/openai-errors.ts';
import {
  CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
  CHAT_TARGET_REQUEST,
  createEnforceStreamCompletenessStage,
  isOpenAIResponsesFirstOutputToken,
} from '../common/index.ts';
import {
  createOpenAIResponsesStreamCompletenessTracker,
  openaiResponsesUsageOptions,
} from './lib/usage.ts';
import { normalizeOpenAIResponsesUsageStage } from './stages/normalize-usage.ts';
import {
  shapeOpenAIResponsesInputTokensRequestStage,
  shapeOpenAIResponsesRequestStage,
} from './stages/shape-request.ts';
import {
  shimOpenAIResponsesAgentMessageStage,
  shimOpenAIResponsesInputTokensAgentMessageStage,
} from './stages/shim-agent-message.ts';
import {
  shimOpenAIResponsesCustomToolStage,
  shimOpenAIResponsesInputTokensCustomToolStage,
} from './stages/shim-custom-tool.ts';
import {
  shimOpenAIResponsesInputTokensStandaloneToolOutputStage,
  shimOpenAIResponsesStandaloneToolOutputStage,
} from './stages/shim-standalone-tool-output.ts';
import { compose, required } from '@floway-dev/pipeline';
import { OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE } from '@floway-dev/protocols/openai-responses';
import { protocolOpSpaces, type OpenAIResponsesAction } from '@floway-dev/upstream';

export const openaiResponsesTarget = compose({
  name: 'gateway:openai-responses:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
  request: CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    shimOpenAIResponsesAgentMessageStage,
    shimOpenAIResponsesStandaloneToolOutputStage,
    shimOpenAIResponsesCustomToolStage,
    createRetainOnClientDisconnectStage('openaiResponses'),
    createRecordMeteringStage('openaiResponses', {
      operation: 'chat',
      needs: { action: required<OpenAIResponsesAction>() },
      measureStreamingTiming: req => req.action !== 'compact',
      isFirstOutputToken: isOpenAIResponsesFirstOutputToken,
      isInBandError: event => event.type === 'error' || event.type === 'response.failed',
      usage: openaiResponsesUsageOptions,
    }),
    // Final stateless gateway shaping pass (canonical input normalization +
    // `model.options` + `candidate.rules`); semantic shims and
    // client-policy transforms sit before it. Keep placement comments
    // synchronized across the four chat targets.
    shapeOpenAIResponsesRequestStage,
    normalizeOpenAIResponsesUsageStage,
    createEnforceStreamCompletenessStage('openaiResponses', {
      missingTerminalMessage: OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
      createTracker: createOpenAIResponsesStreamCompletenessTracker,
    }),
    createDispatchUpstreamStage('openaiResponses', {
      unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiResponses'),
    }),
  ],
});

export const openaiResponsesInputTokensTarget = compose({
  name: 'gateway:openai-responses-input-tokens:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponsesInputTokens],
  request: CHAT_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    shimOpenAIResponsesInputTokensAgentMessageStage,
    shimOpenAIResponsesInputTokensStandaloneToolOutputStage,
    shimOpenAIResponsesInputTokensCustomToolStage,
    createRetainOnClientDisconnectStage('openaiResponsesInputTokens'),
    createRecordMeteringStage('openaiResponsesInputTokens', {
      operation: 'chat',
    }),
    // Same shaping boundary as `openaiResponsesTarget`; keep placement
    // comments synchronized across the four chat targets.
    shapeOpenAIResponsesInputTokensRequestStage,
    createDispatchUpstreamStage('openaiResponsesInputTokens', {
      unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiResponsesInputTokens'),
    }),
  ],
});
