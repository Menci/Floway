import { copilotBaseFacts } from '../../../dispatch.ts';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesUpstreamPayload } from '@floway-dev/upstream';

const ALLOWED_ANTHROPIC_BETAS = new Set([
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'advanced-tool-use-2025-11-20',
]);
const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14';
const CONTEXT_MANAGEMENT_BETA = 'context-management-2025-06-27';

const space = copilotBaseFacts.extend<{ payload: AnthropicMessagesUpstreamPayload }>();

// Copilot rejects unknown beta values. Preserve the supported subset of the
// caller's Anthropic Messages beta intent, synthesize VS Code's thinking default only
// when the caller supplied no beta intent, and keep context_management paired
// with its required token.
// https://github.com/microsoft/vscode/blob/a234109a108ad2ca78b7d0883688b0a84e3fab42/extensions/copilot/src/platform/endpoint/node/chatEndpoint.ts#L262-L282
// https://github.com/microsoft/vscode/blob/a234109a108ad2ca78b7d0883688b0a84e3fab42/extensions/copilot/src/extension/chatSessions/claude/node/claudeLanguageModelServer.ts#L413-L427
export const normalizeAnthropicBetaStage = space.defineStage({
  name: 'copilot:anthropic-messages:normalize-anthropic-beta',
  through: {
    request: {
      needs: { payload: required },
      provides: { payload: required },
    },
  },
  execute: async (facts, scope) => {
    const callerSuppliedBeta = facts.payload.anthropicBeta.length > 0;
    const nextBeta = [...new Set(facts.payload.anthropicBeta.filter(beta => ALLOWED_ANTHROPIC_BETAS.has(beta)))];

    const thinking = facts.payload.body.thinking;
    const isAdaptiveThinking = thinking?.type === 'adaptive';
    if (!callerSuppliedBeta && (thinking?.type === 'enabled' ? thinking.budget_tokens : undefined) && !isAdaptiveThinking) {
      nextBeta.push(INTERLEAVED_THINKING_BETA);
    }

    const body = facts.payload.body as typeof facts.payload.body & { context_management?: unknown };
    if (body.context_management !== undefined && !nextBeta.includes(CONTEXT_MANAGEMENT_BETA)) {
      nextBeta.push(CONTEXT_MANAGEMENT_BETA);
    }

    return await scope.next({
      ...facts,
      payload: {
        ...facts.payload,
        anthropicBeta: nextBeta,
      },
    });
  },
});
