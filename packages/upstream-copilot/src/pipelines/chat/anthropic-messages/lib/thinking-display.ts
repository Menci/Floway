import { copilotRawModelId } from '../../../../model-name.ts';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
  AnthropicMessagesThinkingDisplay,
} from '@floway-dev/protocols/anthropic-messages';

const CLAUDE_VERSION_PATTERN = /(?:^|-)(\d+)\.(\d+)(?=-|$)/;

const isAnthropicMessagesThinkingDisplay = (value: unknown): value is AnthropicMessagesThinkingDisplay =>
  value === 'omitted' || value === 'summarized' || value === 'full';

const isClaudeVersionAtLeast = (model: string, major: number, minor: number): boolean => {
  const normalized = copilotRawModelId(model);
  if (!normalized.startsWith('claude-')) return false;

  const match = normalized.match(CLAUDE_VERSION_PATTERN);
  if (!match) return false;

  const modelMajor = Number(match[1]);
  const modelMinor = Number(match[2]);

  return modelMajor > major || (modelMajor === major && modelMinor >= minor);
};

export const resolveAnthropicMessagesDownstreamThinkingDisplay = (
  body: Pick<AnthropicMessagesPayload, 'thinking'>,
  modelId: string,
): AnthropicMessagesThinkingDisplay | undefined => {
  const thinking = body.thinking;
  const display = thinking?.type === 'enabled' || thinking?.type === 'adaptive' ? thinking.display : undefined;
  if (display !== undefined) {
    return isAnthropicMessagesThinkingDisplay(display) ? display : undefined;
  }

  return isClaudeVersionAtLeast(modelId, 4, 7) ? 'omitted' : 'summarized';
};

/**
 * Force `thinking.display = 'summarized'` upstream when downstream expects
 * omitted or default summarized display so token-level `thinking_delta` SSE
 * keeps flowing during long reasoning turns and avoids Copilot's ~60s idle
 * timeout. When downstream expects omitted display, `omitThinkingTextFromEvent`
 * blanks thinking text and drops `thinking_delta` frames while preserving
 * signatures verbatim.
 *
 * References:
 * - https://github.com/ericc-ch/copilot-api/issues/223
 * - https://github.com/copilot-extensions/user-feedback/issues/2
 * - https://github.com/microsoft/vscode-copilot-release/issues/7640
 * - https://github.com/github/copilot-cli/issues/686
 * - https://github.com/anthropics/claude-code/issues/46987
 */
export const promoteThinkingDisplay = (
  body: AnthropicMessagesPayload,
  modelId: string,
): { readonly body: AnthropicMessagesPayload; readonly shouldExposeOmitted: boolean } => {
  const downstreamDisplay = resolveAnthropicMessagesDownstreamThinkingDisplay(body, modelId);
  const thinking = body.thinking;
  const hasActiveThinking = thinking?.type === 'enabled' || thinking?.type === 'adaptive';
  const shouldExposeOmitted = hasActiveThinking && downstreamDisplay === 'omitted';

  if (hasActiveThinking && downstreamDisplay !== undefined && downstreamDisplay !== 'full') {
    return {
      body: {
        ...body,
        thinking: { ...thinking, display: 'summarized' },
      },
      shouldExposeOmitted,
    };
  }

  return { body, shouldExposeOmitted };
};

export const omitThinkingTextFromEvent = (
  event: AnthropicMessagesStreamEventEx,
): AnthropicMessagesStreamEventEx | undefined => {
  if (event.type === 'content_block_start' && event.content_block.type === 'thinking') {
    return {
      ...event,
      content_block: {
        ...event.content_block,
        thinking: '',
      },
    };
  }

  if (event.type === 'content_block_delta' && event.delta.type === 'thinking_delta') {
    return undefined;
  }

  return event;
};
