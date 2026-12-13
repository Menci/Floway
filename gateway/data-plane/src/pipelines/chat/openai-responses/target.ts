import {
  createOpenAIResponsesStreamCompletenessTracker,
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
  CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
  createEnforceStreamCompletenessStage,
  isOpenAIResponsesFirstOutputToken,
} from '../common/index.ts';
import { compose, defineStep, optional, required } from '@floway-dev/pipeline';
import { OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE } from '@floway-dev/protocols/openai-responses';
import {
  classifyOpenAIResponsesPreviousResponseMismatch,
  protocolOpSpaces,
  type OpenAIResponsesAction,
  type OpenAIResponsesUpstreamLinkTarget,
  type OpenAIResponsesUpstreamSessionMode,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

export const openaiResponsesSessionTarget = compose({
  name: 'gateway:openai-responses:session-target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
  request: {
    ...CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
    'openaiResponses.stateful.upstreamMode': optional,
  },
  response: {
    ...GATEWAY_CORE_RESPONSE,
    'openaiResponses.stateful.linkTarget': optional,
  },
  stages: [
    shimOpenAIResponsesAgentMessageStage,
    shimOpenAIResponsesStandaloneToolOutputStage,
    shimOpenAIResponsesCollaborationStage,
    shimOpenAIResponsesCustomToolStage,
    createRecordMeteringStage('openaiResponses', {
      operation: 'chat',
      needs: {
        action: required<OpenAIResponsesAction>(),
        'openaiResponses.stateful.upstreamMode': optional<OpenAIResponsesUpstreamSessionMode>(),
      },
      measureStreamingTiming: req => req.action !== 'compact',
      isFirstOutputToken: isOpenAIResponsesFirstOutputToken,
      isInBandError: event => event.type === 'error' || event.type === 'response.failed',
      skipErrorMetering: (error, req) =>
        req['openaiResponses.stateful.upstreamMode']?.kind === 'direct'
        && classifyOpenAIResponsesPreviousResponseMismatch(error) !== 'none',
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

const discardOpenAIResponsesLinkTargetStage = defineStep({
  name: 'gateway:openai-responses:discard-link-target',
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
      'openaiResponses.stateful.linkTarget': optional<OpenAIResponsesUpstreamLinkTarget>(),
    },
    consumes: ['openaiResponses.stateful.linkTarget'],
    provides: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
  },
  execute: async (req, scope) => {
    const { 'openaiResponses.stateful.linkTarget': _discarded, ...rest } = await scope.next(req);
    return rest;
  },
});

export const openaiResponsesTarget = compose({
  name: 'gateway:openai-responses:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
  request: CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    discardOpenAIResponsesLinkTargetStage,
    openaiResponsesSessionTarget,
  ],
});
