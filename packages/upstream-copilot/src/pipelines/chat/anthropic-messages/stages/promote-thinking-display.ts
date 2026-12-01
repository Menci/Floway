import { copilotRawModelId } from '../../../../model-name.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesThinkingDisplay,
} from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModelSnapshot, UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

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
  payload: AnthropicMessagesPayload,
  modelId: string,
): AnthropicMessagesThinkingDisplay | undefined => {
  const thinking = payload.thinking;
  const display = thinking?.type === 'enabled' || thinking?.type === 'adaptive' ? thinking.display : undefined;
  if (display !== undefined) {
    return isAnthropicMessagesThinkingDisplay(display) ? display : undefined;
  }

  return isClaudeVersionAtLeast(modelId, 4, 7) ? 'omitted' : 'summarized';
};

/**
 * Force `thinking.display = 'summarized'` upstream so token-level thinking SSE
 * keeps flowing across Copilot's ~60s response-idle timeout, then strip
 * thinking text/deltas downstream when the caller's effective display was
 * `'omitted'` while preserving every `signature` byte.
 *
 * References:
 * - https://github.com/ericc-ch/copilot-api/issues/223
 * - https://github.com/copilot-extensions/user-feedback/issues/2
 * - https://github.com/microsoft/vscode-copilot-release/issues/7640
 * - https://github.com/github/copilot-cli/issues/686
 * - https://github.com/github/copilot-cli/issues/1614
 * - https://github.com/anthropics/claude-code/issues/46987
 * - https://github.com/anthropics/claude-code/issues/50477
 */
const space = copilotFactsFor<'anthropicMessages'>();

export const promoteThinkingDisplay = space.defineStage({
  name: 'copilot.anthropicMessages.promoteThinkingDisplay',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'anthropicMessages'>>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        payload: required<UpstreamPayload<'anthropicMessages'>>(),
      },
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'anthropicMessages'>>() },
      provides: { outcome: required<UpstreamOutcome<'anthropicMessages'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const { payload } = facts;
    const display = resolveAnthropicMessagesDownstreamThinkingDisplay(payload, facts.model.id);
    const thinking = payload.thinking;
    const active = thinking?.type === 'enabled' || thinking?.type === 'adaptive';
    const shouldStripOmitted = active && display === 'omitted';
    const nextFacts = active && display !== undefined && display !== 'full'
      ? { ...facts, payload: { ...payload, thinking: { ...thinking, display: 'summarized' as const } } }
      : facts;
    const back = await scope.next(nextFacts);
    const { outcome } = back;
    if (!shouldStripOmitted || outcome.kind !== 'stream') return back;

    const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
      for await (const item of producer.read(source)) {
        if (!item.ok) {
          yield item;
          return;
        }
        const event = item.value;
        if (event.type === 'content_block_delta' && event.delta.type === 'thinking_delta') continue;
        yield event.type === 'content_block_start' && event.content_block.type === 'thinking'
          ? { ok: true, value: { ...event, content_block: { ...event.content_block, thinking: '' } } }
          : item;
      }
    });
    return { ...back, outcome: { kind: 'stream', stream } };
  },
});
