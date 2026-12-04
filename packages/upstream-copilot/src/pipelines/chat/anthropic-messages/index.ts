import { CONTEXT_1M_BETA, copilotModelSupportsFastVariant } from '../../../model-selection.ts';
import { rawModelFor, type CopilotUpstreamData } from '../../../models.ts';
import { composeCopilotBespokePipeline, defineCopilotOpFacts } from '../../dispatch.ts';
import { applyTopLevelCacheControlStage } from './stages/apply-top-level-cache-control.ts';
import { compressImagesStage } from './stages/compress-images.ts';
import { handleSpeedFastStage } from './stages/handle-speed-fast.ts';
import { normalizeAnthropicBetaStage } from './stages/normalize-anthropic-beta.ts';
import { promoteThinkingDisplayStage } from './stages/promote-thinking-display.ts';
import { rewriteContextWindowErrorStage } from './stages/rewrite-context-window-error.ts';
import { setClaudeAgentHeadersStage } from './stages/set-claude-agent-headers.ts';
import { setCompactHeadersStage } from './stages/set-compact-headers.ts';
import { setInitiatorHeaderStage } from './stages/set-initiator-header.ts';
import { setInteractionIdHeaderStage } from './stages/set-interaction-id-header.ts';
import { setVisionHeaderStage } from './stages/set-vision-header.ts';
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

const messagesSpace = defineCopilotOpFacts<'anthropicMessages'>();

const selectMessagesVariantStage = messagesSpace.defineStage({
  name: 'copilot:anthropic-messages:select-variant',
  through: {
    request: {
      needs: { model: required, payload: required },
      provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const { body, anthropicBeta } = facts.payload;
    // Fast Mode is a hard contract on the request side: Anthropic returns HTTP
    // 400 invalid_request_error when a model does not support it, with no
    // silent fallback to standard speed. Copilot never echoes `usage.speed`,
    // so validate before variant selection and dispatch.
    // https://docs.claude.com/en/build-with-claude/fast-mode
    // https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/ai/test/anthropic-fast-mode.test.ts
    if (body.speed === 'fast') {
      const upstreamData = facts.model.upstreamData as CopilotUpstreamData;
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
                  message: `'${facts.model.id}' does not support the \`speed\` parameter.`,
                },
              },
              'local',
            ),
          },
        };
      }
    }

    const rawModel = rawModelFor(facts.model, 'anthropicMessages', {
      context1m: anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: anthropicMessagesReasoningEffort(body),
      fast: body.speed === 'fast',
    });

    return await scope.next({
      ...facts,
      'copilot.rawModelId': rawModel.id,
      'copilot.headers': [],
    });
  },
});

const countTokensSpace = defineCopilotOpFacts<'anthropicMessagesCountTokens'>();

const selectCountTokensVariantStage = countTokensSpace.defineStage({
  name: 'copilot:anthropic-messages-count-tokens:select-variant',
  through: {
    request: {
      needs: { model: required, payload: required },
      provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
    },
  },
  execute: async (facts, scope) => {
    const { body, anthropicBeta } = facts.payload;
    const rawModel = rawModelFor(facts.model, 'anthropicMessages', {
      context1m: anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: anthropicMessagesReasoningEffort(body),
    });

    return await scope.next({
      ...facts,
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
//   same pass. setInitiatorHeaderStage re-derives x-initiator from the final
//   last-message structure, and normalizeAnthropicBetaStage closes the lane.
export const copilotAnthropicMessagesPipeline = composeCopilotBespokePipeline({
  op: 'anthropicMessages',
  name: 'copilot:anthropic-messages',
  before: [
    rewriteContextWindowErrorStage,
    selectMessagesVariantStage,
    setCompactHeadersStage,
    setClaudeAgentHeadersStage,
    setInteractionIdHeaderStage,
    compressImagesStage,
    handleSpeedFastStage,
    promoteThinkingDisplayStage,
    applyTopLevelCacheControlStage,
    stripCacheControlExtensionsStage,
    stripEagerInputStreamingStage,
    setVisionHeaderStage,
    setInitiatorHeaderStage,
    normalizeAnthropicBetaStage,
  ],
  buildRequest: ({ payload, rawModelId, headers }) => ({
    path: '/v1/messages',
    contentType: 'application/json',
    headers: applyAnthropicBetaHeader(headers, payload.anthropicBeta),
    body: encodeJsonBody({ ...payload.body, model: rawModelId, stream: true }),
  }),
  response: {
    mode: 'stream',
    decode: (bytes, signal) => decodeAnthropicMessagesStream(bytes, { signal }),
  },
});

export const copilotAnthropicMessagesCountTokensPipeline = composeCopilotBespokePipeline({
  op: 'anthropicMessagesCountTokens',
  name: 'copilot:anthropic-messages-count-tokens',
  before: [
    selectCountTokensVariantStage,
    compressImagesStage,
    setVisionHeaderStage,
    setInitiatorHeaderStage,
    normalizeAnthropicBetaStage,
  ],
  buildRequest: ({ payload, rawModelId, headers }) => ({
    path: '/v1/messages/count_tokens',
    contentType: 'application/json',
    headers: applyAnthropicBetaHeader(headers, payload.anthropicBeta),
    body: encodeJsonBody({ ...payload.body, model: rawModelId }),
  }),
  response: { mode: 'json' },
});
