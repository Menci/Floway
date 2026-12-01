import { CLAUDE_AGENT_USER_AGENT } from '../../../../auth.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { parseUserIdMetadata } from '../lib/detect-claude-code-metadata.ts';
import { deleteHeader, setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

/**
 * Re-tag native Anthropic Messages requests from Claude Code SDK proxy with
 * `messages-proxy` intent, Claude Code user-agent, and no
 * `copilot-integration-id`.
 *
 * `claude-opus-4-8` is excluded because its upstream WAF rejects that header
 * combination with 403 while accepting the default `vscode-chat` identity.
 *
 * References:
 * - https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/chatSessions/claude/node/claudeLanguageModelServer.ts#L479-L516
 * - https://github.com/caozhiyuan/copilot-api/blob/88840ed80000635902b90a35989b1e795d289fdf/src/services/copilot/create-messages.ts#L110-L116
 * - https://github.com/caozhiyuan/copilot-api/blob/88840ed80000635902b90a35989b1e795d289fdf/src/services/copilot/create-chat-completions.ts#L45-L61
 */
const UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY = new Set(['claude-opus-4-8']);

const shapeSetClaudeAgentHeaders = (
  payload: Pick<AnthropicMessagesPayload, 'metadata'>,
  headers: HttpHeaders,
  modelId: string,
): HttpHeaders => {
  if (UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY.has(modelId)) return headers;
  const { safetyIdentifier, sessionId } = parseUserIdMetadata(payload.metadata?.user_id ?? undefined);
  if (!safetyIdentifier || !sessionId) return headers;
  const withoutIntegration = deleteHeader(headers, 'copilot-integration-id');
  const interaction = setHeader(withoutIntegration, 'x-interaction-type', 'messages-proxy');
  const intent = setHeader(interaction, 'openai-intent', 'messages-proxy');
  return setHeader(intent, 'user-agent', CLAUDE_AGENT_USER_AGENT);
};

const space = copilotFactsFor<'anthropicMessages'>();

export const setClaudeAgentHeaders = space.defineStage({
  name: 'copilot.anthropicMessages.setClaudeAgentHeaders',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'anthropicMessages'>>(),
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const headers = shapeSetClaudeAgentHeaders(facts.payload, facts['http.headers'], facts.model.id);
    return await scope.next(headers === facts['http.headers'] ? facts : { ...facts, 'http.headers': headers });
  },
});
