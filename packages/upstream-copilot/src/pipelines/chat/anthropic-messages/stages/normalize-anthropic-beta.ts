import { copilotOpSpaces, type CopilotOpRequest } from '../../../dispatch.ts';
import { required, type Step } from '@floway-dev/pipeline';
import { UPSTREAM_OP_SLUG, type UpstreamResponse, type UpstreamServices } from '@floway-dev/upstream';

const ALLOWED_ANTHROPIC_BETAS = new Set([
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'advanced-tool-use-2025-11-20',
]);
const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14';
const CONTEXT_MANAGEMENT_BETA = 'context-management-2025-06-27';

type AnthropicMessagesOp = 'anthropicMessages' | 'anthropicMessagesCountTokens';

// Copilot rejects unknown beta values. Preserve the supported subset of the
// caller's Anthropic Messages beta intent, synthesize VS Code's thinking default only
// when the caller supplied no beta intent, and keep context_management paired
// with its required token.
// https://github.com/microsoft/vscode/blob/a234109a108ad2ca78b7d0883688b0a84e3fab42/extensions/copilot/src/platform/endpoint/node/chatEndpoint.ts#L262-L282
// https://github.com/microsoft/vscode/blob/a234109a108ad2ca78b7d0883688b0a84e3fab42/extensions/copilot/src/extension/chatSessions/claude/node/claudeLanguageModelServer.ts#L413-L427
export const createNormalizeAnthropicBetaStage = <Op extends AnthropicMessagesOp>(
  op: Op,
): Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = copilotOpSpaces[op];
  return space.stage.step({
    name: `copilot:${UPSTREAM_OP_SLUG[op]}:normalize-anthropic-beta`,
    request: {
      needs: { payload: required },
      provides: { payload: required },
    },
    execute: async (req, scope) => {
      const callerSuppliedBeta = req.payload.anthropicBeta.length > 0;
      const nextBeta = [...new Set(req.payload.anthropicBeta.filter(beta => ALLOWED_ANTHROPIC_BETAS.has(beta)))];

      const thinking = req.payload.body.thinking;
      const isAdaptiveThinking = thinking?.type === 'adaptive';
      if (!callerSuppliedBeta && (thinking?.type === 'enabled' ? thinking.budget_tokens : undefined) && !isAdaptiveThinking) {
        nextBeta.push(INTERLEAVED_THINKING_BETA);
      }

      const body = req.payload.body as typeof req.payload.body & { context_management?: unknown };
      if (body.context_management !== undefined && !nextBeta.includes(CONTEXT_MANAGEMENT_BETA)) {
        nextBeta.push(CONTEXT_MANAGEMENT_BETA);
      }

      return await scope.next({
        ...req,
        payload: {
          ...req.payload,
          anthropicBeta: nextBeta,
        },
      });
    },
  });
};
