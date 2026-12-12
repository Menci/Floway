import { syntheticStreamFromCompaction } from './lib/compact.ts';
import {
  createOpenAIResponsesStreamCompletenessTracker,
  openaiResponsesUsageOptions,
} from './lib/usage.ts';
import {
  openaiResponsesActionSpace,
  type OpenAIResponsesAction,
} from './space.ts';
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
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
} from '../../common/index.ts';
import { openaiUnsupportedUpstreamError } from '../../common/lib/openai-errors.ts';
import {
  CHAT_TARGET_REQUEST,
  createEnforceStreamCompletenessStage,
  isOpenAIResponsesFirstOutputToken,
} from '../common/index.ts';
import {
  compose,
  defineBranch,
  defineStep,
  optional,
  required,
} from '@floway-dev/pipeline';
import {
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import {
  OPERATION_RESPONSE,
  operationOk,
  protocolOpSpaces,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

// Adapts the unary `/responses/compact` upstream wire boundary: strips
// gateway-only `store`/`stream` on egress and consumes `outbound.http.dialStartedAt`
// on ingress so streaming TTFT/TPOT metering naturally records neutral samples
// for non-streaming compaction turns.
const adaptOpenAIResponsesCompactWireStage = defineStep({
  name: 'gateway:openai-responses-compact:adapt-wire',
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: {
      'outbound.http.dialStartedAt': optional<number>(),
    },
    consumes: ['outbound.http.dialStartedAt'],
  },
  execute: async (req, scope) => {
    const nextReq = !('store' in req.payload) && !('stream' in req.payload)
      ? req
      : (() => {
          const { store: _store, stream: _stream, ...payload } = req.payload;
          return { ...req, payload };
        })();
    const res = await scope.next(nextReq);
    const { 'outbound.http.dialStartedAt': _dialStartedAt, ...rest } = res;
    return rest;
  },
});

const dispatchOpenAIResponsesGenerateTarget = compose({
  name: 'gateway:openai-responses:dispatch-generate',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
  request: GATEWAY_TARGET_REQUEST,
  response: OPERATION_RESPONSE,
  stages: [
    createDispatchUpstreamStage('openaiResponses', {
      unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiResponses'),
    }),
  ],
});

const dispatchOpenAIResponsesCompactTarget = compose({
  name: 'gateway:openai-responses:dispatch-compact',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponsesCompact],
  request: GATEWAY_TARGET_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    adaptOpenAIResponsesCompactWireStage,
    createDispatchUpstreamStage('openaiResponsesCompact', {
      unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiResponsesCompact'),
    }),
  ],
});

const dispatchOpenAIResponsesUpstreamStage = defineBranch({
  name: 'gateway:openai-responses:dispatch-upstream-action',
  request: {
    openaiResponsesAction: optional<OpenAIResponsesAction>(),
  },
  to: {
    generate: {},
    compact: {
      response: {
        needs: {
          response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
        },
        provides: {
          response: required<ProtocolOperationResult<'openaiResponses'>>(),
        },
      },
    },
  },
  execute: async (req, scope) => {
    if (req.openaiResponsesAction !== 'compact') {
      return await scope.to.generate(req);
    }
    const res = await scope.to.compact(req);
    if (!res.response.ok) return { ...res, response: res.response };
    const { head, body } = res.response.value;
    return {
      ...res,
      response: operationOk(head, syntheticStreamFromCompaction(scope, body)),
    };
  },
}).to({
  generate: dispatchOpenAIResponsesGenerateTarget,
  compact: dispatchOpenAIResponsesCompactTarget,
});

export const openaiResponsesTarget = compose({
  name: 'gateway:openai-responses:target',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses, openaiResponsesActionSpace],
  request: { ...CHAT_TARGET_REQUEST, openaiResponsesAction: optional },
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
    shapeOpenAIResponsesRequestStage,
    normalizeOpenAIResponsesUsageStage,
    createEnforceStreamCompletenessStage('openaiResponses', {
      missingTerminalMessage: OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
      createTracker: createOpenAIResponsesStreamCompletenessTracker,
    }),
    dispatchOpenAIResponsesUpstreamStage,
  ],
});
