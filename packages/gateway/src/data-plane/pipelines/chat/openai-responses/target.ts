import { normalizeOpenAIResponsesCompactUsageStage } from './compact/stages/normalize-usage.ts';
import {
  prepareOpenAIResponsesCompactHostedToolsStage,
  shimOpenAIResponsesCompactCollaborationStage,
  shimOpenAIResponsesCompactCustomToolStage,
  shimOpenAIResponsesCompactInputStage,
  stripOpenAIResponsesCompactRequestFlagsStage,
} from './compact/stages/shim-native.ts';
import {
  createOpenAIResponsesStreamCompletenessTracker,
  openaiResponsesCompactUsageOptions,
  openaiResponsesUsageOptions,
} from './lib/usage.ts';
import { normalizeOpenAIResponsesUsageStage } from './stages/normalize-usage.ts';
import { shapeOpenAIResponsesRequestStage } from './stages/shape-request.ts';
import { shimOpenAIResponsesAgentMessageStage } from './stages/shim-agent-message.ts';
import { shimOpenAIResponsesCollaborationStage } from './stages/shim-collaboration.ts';
import { shimOpenAIResponsesCustomToolStage } from './stages/shim-custom-tool.ts';
import { shimOpenAIResponsesStandaloneToolOutputStage } from './stages/shim-standalone-tool-output.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
} from '../../common/index.ts';
import { openaiUnsupportedUpstreamError } from '../../common/lib/openai-errors.ts';
import {
  CHAT_TARGET_REQUEST,
  createEnforceStreamCompletenessStage,
  isOpenAIResponsesFirstOutputToken,
} from '../common/index.ts';
import { compose } from '@floway-dev/pipeline';
import { OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE } from '@floway-dev/protocols/openai-responses';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const openaiResponsesTarget = compose({
  name: 'gateway:openai-responses:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
  request: CHAT_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    shimOpenAIResponsesAgentMessageStage,
    shimOpenAIResponsesStandaloneToolOutputStage,
    shimOpenAIResponsesCollaborationStage,
    shimOpenAIResponsesCustomToolStage,
    createRecordMeteringStage('openaiResponses', {
      operation: 'chat',
      isFirstOutputToken: isOpenAIResponsesFirstOutputToken,
      isInBandError: event => event.type === 'error' || event.type === 'response.failed',
      usage: openaiResponsesUsageOptions,
    }),
    // Final stateless gateway shaping pass (`model.enabledFlags` + `candidate.rules`);
    // semantic shims and client-policy transforms sit before it. Keep placement
    // comments synchronized across the four chat targets.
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

export const openaiResponsesCompactTarget = compose({
  name: 'gateway:openai-responses-compact:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponsesCompact],
  request: CHAT_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    shimOpenAIResponsesCompactInputStage,
    prepareOpenAIResponsesCompactHostedToolsStage,
    shimOpenAIResponsesCompactCollaborationStage,
    shimOpenAIResponsesCompactCustomToolStage,
    createRecordMeteringStage('openaiResponsesCompact', {
      operation: 'chat',
      usage: openaiResponsesCompactUsageOptions,
    }),
    // Shared stateless gateway shaping pass; `/compact` strips Responses-only
    // flags (`stripOpenAIResponsesCompactRequestFlagsStage`) immediately after.
    // Keep placement comments synchronized across the four chat targets.
    shapeOpenAIResponsesRequestStage,
    stripOpenAIResponsesCompactRequestFlagsStage,
    normalizeOpenAIResponsesCompactUsageStage,
    createDispatchUpstreamStage('openaiResponsesCompact', {
      unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiResponsesCompact'),
    }),
  ],
});
