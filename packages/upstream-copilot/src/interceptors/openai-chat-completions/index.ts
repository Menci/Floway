// Copilot-only OpenAI Chat Completions workarounds. The boundary chain runs inside
// `provider.callOpenAIChatCompletions`, so the gateway main flow never knows that
// Copilot has OpenAI Chat Completions interceptors at all.

import { withToolArgumentWhitespaceAborted } from './abort-on-tool-argument-whitespace.ts';
import { withCacheControlMarkersAttached } from './attach-cache-control-markers.ts';
import { withInlineImagesCompressed } from './compress-images.ts';
import { withInitiatorHeaderSet } from './set-initiator-header.ts';
import { withVisionHeaderSet } from './set-vision-header.ts';
import { withGeminiToolCallContentSplit } from './split-gemini-tool-call-content.ts';
import type { CopilotOpenAIChatCompletionsBoundaryInterceptor } from './types.ts';

// Order matters: payload-mutating interceptors run first so the header
// interceptors see the final outgoing payload, then the header interceptors
// populate `ctx.headers` for the upstream call. Gemini content splitting runs
// before cache-control attachment so ephemeral markers attach to the split
// text message rather than the `content: null` tool-call message.
export const COPILOT_OPENAI_CHAT_COMPLETIONS_BOUNDARY = [
  withInlineImagesCompressed,
  withGeminiToolCallContentSplit,
  withCacheControlMarkersAttached,
  withToolArgumentWhitespaceAborted,
  withInitiatorHeaderSet,
  withVisionHeaderSet,
] as const satisfies readonly CopilotOpenAIChatCompletionsBoundaryInterceptor[];
