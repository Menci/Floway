import { CONTEXT_1M_BETA, copilotModelSupportsFastVariant } from '../../../model-selection.ts';
import { rawModelFor, type CopilotUpstreamData } from '../../../models.ts';
import { composeCopilotBespokePipeline, copilotOpSpaces } from '../../dispatch.ts';
import { applyTopLevelCacheControlStage } from './stages/apply-top-level-cache-control.ts';
import { createCompressImagesStage } from './stages/compress-images.ts';
import { handleSpeedFastStage } from './stages/handle-speed-fast.ts';
import { createNormalizeAnthropicBetaStage } from './stages/normalize-anthropic-beta.ts';
import { promoteThinkingDisplayStage } from './stages/promote-thinking-display.ts';
import { rewriteContextWindowErrorStage } from './stages/rewrite-context-window-error.ts';
import { setClaudeAgentHeadersStage } from './stages/set-claude-agent-headers.ts';
import { setCompactHeadersStage } from './stages/set-compact-headers.ts';
import { createSetInitiatorHeaderStage } from './stages/set-initiator-header.ts';
import { setInteractionIdHeaderStage } from './stages/set-interaction-id-header.ts';
import { createSetVisionHeaderStage } from './stages/set-vision-header.ts';
import { stripCacheControlExtensionsStage } from './stages/strip-cache-control-extensions.ts';
import { stripEagerInputStreamingStage } from './stages/strip-eager-input-streaming.ts';
import { deleteHeader, required, setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream, type AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { encodeJsonBody, jsonProtocolError } from '@floway-dev/upstream';

const anthropicMessagesReasoningEffort = (body: AnthropicMessagesPayload): string | undefined =>
  body.output_config?.effort ?? undefined;

const applyAnthropicBetaHeader = (headers: HttpHeaders, anthropicBeta: readonly string[]): HttpHeaders =>
  anthropicBeta.length > 0
    ? setHeader(headers, 'anthropic-beta', anthropicBeta.join(','))
    : deleteHeader(headers, 'anthropic-beta');

const messagesSpace = copilotOpSpaces.anthropicMessages;

const selectMessagesVariantStage = messagesSpace.stage.step({
  name: 'copilot:anthropic-messages:select-variant',
  request: {
    needs: { model: required, payload: required },
    provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
  },
  shortCircuit: {
    http: required,
    outcome: required,
  },
  execute: async (req, scope) => {
    const { body, anthropicBeta } = req.payload;
    // Fast Mode is a hard contract on the request side: Anthropic returns HTTP
    // 400 invalid_request_error when a model does not support it, with no
    // silent fallback to standard speed. Copilot never echoes `usage.speed`,
    // so validate before variant selection and dispatch.
    // https://docs.claude.com/en/build-with-claude/fast-mode
    // https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/ai/test/anthropic-fast-mode.test.ts
    if (body.speed === 'fast') {
      const upstreamData = req.model.upstreamData as CopilotUpstreamData;
      if (!copilotModelSupportsFastVariant(upstreamData.rawModels)) {
        return {
          http: null,
          outcome: {
            kind: 'error',
            error: jsonProtocolError(
              400,
              {
                type: 'error',
                error: {
                  type: 'invalid_request_error',
                  message: `'${req.model.id}' does not support the \`speed\` parameter.`,
                },
              },
              'local',
            ),
          },
        };
      }
    }

    const rawModel = rawModelFor(req.model, 'anthropicMessages', {
      context1m: anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: anthropicMessagesReasoningEffort(body),
      fast: body.speed === 'fast',
    });

    return await scope.next({
      ...req,
      'copilot.rawModelId': rawModel.id,
      'copilot.headers': [],
    });
  },
});

const countTokensSpace = copilotOpSpaces.anthropicMessagesCountTokens;

const selectCountTokensVariantStage = countTokensSpace.stage.step({
  name: 'copilot:anthropic-messages-count-tokens:select-variant',
  request: {
    needs: { model: required, payload: required },
    provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
  },
  execute: async (req, scope) => {
    const { body, anthropicBeta } = req.payload;
    const rawModel = rawModelFor(req.model, 'anthropicMessages', {
      context1m: anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: anthropicMessagesReasoningEffort(body),
    });

    return await scope.next({
      ...req,
      'copilot.rawModelId': rawModel.id,
      'copilot.headers': [],
    });
  },
});

// Order rationale, split into two lanes that run back-to-back:
//
// Lane 1 — source-shape header derivation (reads the pre-mutation payload):
//   - rewriteContextWindowErrorStage wraps the whole chain so any upstream
//     context-window failure is rewritten into an Anthropic-shaped
//     invalid_request_error.
//   - selectMessagesVariantStage validates Fast Mode and selects the raw
//     Copilot variant using pre-mutation beta/speed/effort hints.
//   - setCompactHeadersStage pins compact/auto-continue intent first.
//   - setClaudeAgentHeadersStage overrides those intents (and user-agent /
//     copilot-integration-id) for Claude Code SDK proxy traffic.
//   - setInteractionIdHeaderStage sets `x-interaction-id` from parsed metadata.
//
// Lane 2 — wire-shape mutators followed by header-from-wire derivation:
//   Payload mutators run first so header stages see the final outgoing
//   payload; applyTopLevelCacheControlStage runs before
//   stripCacheControlExtensionsStage so ported markers are cleaned in the
//   same pass. createSetInitiatorHeaderStage re-derives x-initiator from the final
//   last-message structure, and createNormalizeAnthropicBetaStage closes the lane.
export const copilotAnthropicMessagesPipeline = composeCopilotBespokePipeline({
  op: 'anthropicMessages',
  name: 'copilot:anthropic-messages',
  before: [
    rewriteContextWindowErrorStage,
    selectMessagesVariantStage,
    setCompactHeadersStage,
    setClaudeAgentHeadersStage,
    setInteractionIdHeaderStage,
    createCompressImagesStage('anthropicMessages'),
    handleSpeedFastStage,
    promoteThinkingDisplayStage,
    applyTopLevelCacheControlStage,
    stripCacheControlExtensionsStage,
    stripEagerInputStreamingStage,
    createSetVisionHeaderStage('anthropicMessages'),
    createSetInitiatorHeaderStage('anthropicMessages'),
    createNormalizeAnthropicBetaStage('anthropicMessages'),
  ],
  buildRequest: ({ payload, rawModelId, headers }) => ({
    path: '/v1/messages',
    contentType: 'application/json',
    headers: applyAnthropicBetaHeader(headers, payload.anthropicBeta),
    body: encodeJsonBody({ ...payload.body, model: rawModelId, stream: true }),
  }),
  decode: (bytes, signal) => decodeAnthropicMessagesStream(bytes, { signal }),
});

export const copilotAnthropicMessagesCountTokensPipeline = composeCopilotBespokePipeline({
  op: 'anthropicMessagesCountTokens',
  name: 'copilot:anthropic-messages-count-tokens',
  before: [
    selectCountTokensVariantStage,
    createCompressImagesStage('anthropicMessagesCountTokens'),
    createSetVisionHeaderStage('anthropicMessagesCountTokens'),
    createSetInitiatorHeaderStage('anthropicMessagesCountTokens'),
    createNormalizeAnthropicBetaStage('anthropicMessagesCountTokens'),
  ],
  buildRequest: ({ payload, rawModelId, headers }) => ({
    path: '/v1/messages/count_tokens',
    contentType: 'application/json',
    headers: applyAnthropicBetaHeader(headers, payload.anthropicBeta),
    body: encodeJsonBody({ ...payload.body, model: rawModelId }),
  }),
});
