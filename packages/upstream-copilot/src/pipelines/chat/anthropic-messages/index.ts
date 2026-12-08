import { composeCopilotBespokePipeline } from '../../dispatch.ts';
import { applyTopLevelCacheControlStage } from './stages/apply-top-level-cache-control.ts';
import { createCompressImagesStage } from './stages/compress-images.ts';
import { handleSpeedFastStage } from './stages/handle-speed-fast.ts';
import { createNormalizeAnthropicBetaStage } from './stages/normalize-anthropic-beta.ts';
import { promoteThinkingDisplayStage } from './stages/promote-thinking-display.ts';
import { rewriteContextWindowErrorStage } from './stages/rewrite-context-window-error.ts';
import { createSelectVariantStage } from './stages/select-variant.ts';
import { setClaudeAgentHeadersStage } from './stages/set-claude-agent-headers.ts';
import { setCompactHeadersStage } from './stages/set-compact-headers.ts';
import { createSetInitiatorHeaderStage } from './stages/set-initiator-header.ts';
import { setInteractionIdHeaderStage } from './stages/set-interaction-id-header.ts';
import { createSetVisionHeaderStage } from './stages/set-vision-header.ts';
import { stripCacheControlExtensionsStage } from './stages/strip-cache-control-extensions.ts';
import { stripEagerInputStreamingStage } from './stages/strip-eager-input-streaming.ts';
import { deleteHeader, setHeader, type HttpHeaders } from '@floway-dev/pipeline';

const applyAnthropicBetaHeader = (headers: HttpHeaders, anthropicBeta: readonly string[]): HttpHeaders =>
  anthropicBeta.length > 0
    ? setHeader(headers, 'anthropic-beta', anthropicBeta.join(','))
    : deleteHeader(headers, 'anthropic-beta');

// Order rationale, split into two lanes that run back-to-back:
//
// Lane 1 — source-shape header derivation (reads the pre-mutation payload):
//   - rewriteContextWindowErrorStage wraps the whole chain so any upstream
//     context-window failure is rewritten into an Anthropic-shaped
//     invalid_request_error.
//   - createSelectVariantStage validates Fast Mode and selects the raw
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
    createSelectVariantStage('anthropicMessages'),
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
    headers: applyAnthropicBetaHeader(headers, payload.anthropicBeta),
    body: { kind: 'json', value: { ...payload.body, model: rawModelId, stream: true } },
  }),
});

export const copilotAnthropicMessagesCountTokensPipeline = composeCopilotBespokePipeline({
  op: 'anthropicMessagesCountTokens',
  name: 'copilot:anthropic-messages-count-tokens',
  before: [
    createSelectVariantStage('anthropicMessagesCountTokens'),
    createCompressImagesStage('anthropicMessagesCountTokens'),
    createSetVisionHeaderStage('anthropicMessagesCountTokens'),
    createSetInitiatorHeaderStage('anthropicMessagesCountTokens'),
    createNormalizeAnthropicBetaStage('anthropicMessagesCountTokens'),
  ],
  buildRequest: ({ payload, rawModelId, headers }) => ({
    path: '/v1/messages/count_tokens',
    headers: applyAnthropicBetaHeader(headers, payload.anthropicBeta),
    body: { kind: 'json', value: { ...payload.body, model: rawModelId } },
  }),
});
