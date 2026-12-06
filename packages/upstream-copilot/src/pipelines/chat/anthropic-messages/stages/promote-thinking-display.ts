import { copilotRawModelId } from '../../../../model-name.ts';
import { defineCopilotOpSpace } from '../../../dispatch.ts';
import { ok, required, transformStream } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
  AnthropicMessagesThinkingDisplay,
} from '@floway-dev/protocols/anthropic-messages';
import { streamOutcome } from '@floway-dev/upstream';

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
  body: Pick<AnthropicMessagesPayload, 'thinking' | 'model'>,
  modelId: string = body.model,
): AnthropicMessagesThinkingDisplay | undefined => {
  const thinking = body.thinking;
  const display = thinking?.type === 'enabled' || thinking?.type === 'adaptive' ? thinking.display : undefined;
  if (display !== undefined) {
    // Request JSON is not runtime-validated before boundary stages; leave
    // unknown display values untouched so upstream, not this workaround, owns
    // rejecting or accepting future values.
    return isAnthropicMessagesThinkingDisplay(display) ? display : undefined;
  }

  return isClaudeVersionAtLeast(modelId, 4, 7) ? 'omitted' : 'summarized';
};

const omitThinkingTextFromEvent = (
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

const space = defineCopilotOpSpace<'anthropicMessages'>();

/**
 * Workaround for Copilot/Claude turns that go silent during long extended
 * thinking, then surface to clients as `API Error: Network connection lost`,
 * `Stream idle timeout`, or a short no-tool-call turn. The direct Copilot
 * references below document a roughly 60s HTTP response-idle boundary in
 * GitHub Copilot paths; the related client reports show the same user-visible
 * stall/no-output failure shape in official Copilot and Claude Code clients.
 *
 * The native Copilot Anthropic Messages target is the boundary where `thinking.display`
 * controls whether the upstream emits token-level `thinking_delta` SSE while
 * the model is reasoning. Our Copilot probes found Claude 4.7 defaults to
 * omitted display, while 4.6/4.5 default to summarized; forcing summarized
 * upstream keeps data flowing during thinking and avoids the idle gap. To keep
 * downstream omitted semantics, this boundary stage removes only thinking
 * text/deltas after the upstream attempt and preserves every `signature` byte;
 * the same probes showed blank thinking text is accepted, while any signature
 * tampering makes the next Anthropic Messages request fail with 400. Those probes justify
 * the request/response mechanics here; the public references justify why this
 * workaround exists.
 *
 * References:
 * Direct Copilot HTTP idle-boundary reports:
 * - https://github.com/ericc-ch/copilot-api/issues/223
 * - https://github.com/copilot-extensions/user-feedback/issues/2
 * Related official-client and downstream symptoms:
 * - https://github.com/microsoft/vscode-copilot-release/issues/7640
 * - https://github.com/github/copilot-cli/issues/686
 * - https://github.com/github/copilot-cli/issues/1614
 * - https://github.com/anthropics/claude-code/issues/46987
 * - https://github.com/anthropics/claude-code/issues/50477
 */
export const promoteThinkingDisplayStage = space.defineStage({
  name: 'copilot:anthropic-messages:promote-thinking-display',
  needs: { payload: required, model: required },
  through: {
    request: {
      provides: { payload: required },
    },
    response: {
      needs: { outcome: required },
      provides: { outcome: required },
    },
  },
  execute: async (facts, scope) => {
    const downstreamDisplay = resolveAnthropicMessagesDownstreamThinkingDisplay(facts.payload.body, facts.model.id);
    const thinking = facts.payload.body.thinking;
    const hasActiveThinking = thinking?.type === 'enabled' || thinking?.type === 'adaptive';
    const shouldExposeOmitted = hasActiveThinking && downstreamDisplay === 'omitted';

    let nextFacts = facts;
    if (hasActiveThinking && downstreamDisplay !== undefined && downstreamDisplay !== 'full') {
      nextFacts = {
        ...facts,
        payload: {
          ...facts.payload,
          body: {
            ...facts.payload.body,
            thinking: {
              ...thinking,
              display: 'summarized',
            },
          },
        },
      };
    }

    const answer = await scope.next(nextFacts);
    if (!shouldExposeOmitted || answer.outcome.kind !== 'stream') return answer;

    const stream = transformStream(scope, answer.outcome.stream, reader => (async function* () {
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const omitted = omitThinkingTextFromEvent(item.value);
          if (omitted !== undefined) yield ok(omitted);
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...answer,
      outcome: streamOutcome(stream),
    };
  },
});
