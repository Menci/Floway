import { applyTopLevelCacheControl } from './stages/apply-top-level-cache-control.ts';
import { dial } from './stages/dial.ts';
import { handleSpeedFast } from './stages/handle-speed-fast.ts';
import { parse } from './stages/parse.ts';
import { promoteThinkingDisplay } from './stages/promote-thinking-display.ts';
import { rewriteContextWindowError } from './stages/rewrite-context-window-error.ts';
import { selectModel } from './stages/select-model.ts';
import { setClaudeAgentHeaders } from './stages/set-claude-agent-headers.ts';
import { setCompactHeaders } from './stages/set-compact-headers.ts';
import { setInteractionIdHeader } from './stages/set-interaction-id-header.ts';
import { stripCacheControlExtensions } from './stages/strip-cache-control-extensions.ts';
import { stripEagerInputStreaming } from './stages/strip-eager-input-streaming.ts';
import type { CopilotRuntime } from '../../../runtime.ts';
import { copilotFactsFor } from '../../common/facts.ts';
import { createAuthorize } from '../../common/stages/authorize.ts';
import { setIdentityHeaders } from '../../common/stages/set-identity-headers.ts';
import { createStripClientHeaders } from '../../common/stages/strip-client-headers.ts';
import { createAnthropicCompressImages } from '../common/stages/anthropic-compress-images.ts';
import { createAnthropicNormalizeBeta } from '../common/stages/anthropic-normalize-beta.ts';
import { createAnthropicSetInitiatorHeader } from '../common/stages/anthropic-set-initiator-header.ts';
import { createAnthropicSetVisionHeader } from '../common/stages/anthropic-set-vision-header.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  httpTerminal,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const space = copilotFactsFor<'anthropicMessages'>();
const stripAnthropicClientHeaders = createStripClientHeaders(
  'copilot.anthropicMessages.stripClientHeaders',
  name => name === 'anthropic-beta',
);
const setVisionHeader = createAnthropicSetVisionHeader<'anthropicMessages'>('copilot.anthropicMessages.setVisionHeader');
const setInitiatorHeader = createAnthropicSetInitiatorHeader<'anthropicMessages'>('copilot.anthropicMessages.setInitiatorHeader');
const normalizeAnthropicBeta = createAnthropicNormalizeBeta<'anthropicMessages'>('copilot.anthropicMessages.normalizeAnthropicBeta');

export const createAnthropicMessagesPipeline = (
  runtime: CopilotRuntime,
): UpstreamPipeline<'anthropicMessages', UpstreamServices> => space.compose('copilot.anthropicMessages', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'anthropicMessages'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    usageModelKey: optional<string>(),
  },
  stages: [
    stripAnthropicClientHeaders,
    selectModel,
    setIdentityHeaders,
    rewriteContextWindowError,
    setCompactHeaders,
    setClaudeAgentHeaders,
    setInteractionIdHeader,
    createAnthropicCompressImages<'anthropicMessages'>('copilot.anthropicMessages.compressImages', runtime),
    handleSpeedFast,
    promoteThinkingDisplay,
    applyTopLevelCacheControl,
    stripCacheControlExtensions,
    stripEagerInputStreaming,
    setVisionHeader,
    setInitiatorHeader,
    normalizeAnthropicBeta,
    parse,
    dial,
    createAuthorize(runtime),
  ],
  ending: httpTerminal,
});
