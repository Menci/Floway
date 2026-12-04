import { CLAUDE_AGENT_USER_AGENT } from '../../../../auth.ts';
import { defineCopilotOpFacts } from '../../../dispatch.ts';
import { parseUserIdMetadata } from '../lib/claude-code-metadata.ts';
import { required, setHeader } from '@floway-dev/pipeline';

/**
 * When Anthropic Messages traffic comes from the Claude Code SDK proxy, VSCode
 * Copilot Chat re-tags the native Anthropic Messages upstream call with a different
 * intent + user-agent and drops the `copilot-integration-id` it would otherwise
 * pin to `vscode-chat`. We mirror that tagging only when the planner selected
 * a native Anthropic Messages target and both halves of the Claude Code
 * `metadata.user_id` fingerprint are present.
 *
 * Detection requires BOTH safetyIdentifier AND sessionId so we never apply
 * the messages-proxy intent to ordinary chat traffic that happens to share
 * one half of the legacy regex.
 *
 * Sentinel: an empty-string value tells `buildCopilotHeaders` in
 * `packages/upstream-copilot/src/auth.ts` to delete the named base header. We
 * use it to clear `copilot-integration-id` because VSCode Copilot Chat omits
 * that header on Claude Code SDK proxy traffic.
 *
 * Do not put this identity on translated OpenAI Chat Completions / OpenAI Responses targets.
 * The real VS Code path forces an Anthropic Messages API request, and caozhiyuan's gateway
 * applies the same helper only in its `/v1/messages` Copilot caller. Copilot's
 * OpenAI Chat Completions endpoint treats the full messages-proxy + Claude Code UA + no-integration
 * shape as `integrator: claude-code`, which can hide non-Claude OpenAI Chat Completions models.
 *
 * `claude-opus-4-8` is currently excluded: that model's upstream WAF returns
 * a generic 403 ("Access to this endpoint is forbidden") whenever a request
 * carries the Claude-Code-style user-agent without a `copilot-integration-id`
 * header. The same header set is accepted on `claude-opus-4-7`, so the gate
 * is a model-id rollout gap on Copilot's side, not a policy choice on ours.
 * Skipping the rewrite for 4-8 keeps the default Copilot identity (vscode-chat
 * integration id + GitHubCopilotChat UA + conversation-agent intent) in
 * place; that path is 200. TODO: remove this skip once Copilot's upstream
 * accepts the Claude-Code identity on 4-8. Probed 2026-05-29.
 *
 * References:
 * - https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/chatSessions/claude/node/claudeLanguageModelServer.ts#L479-L516
 * - https://github.com/caozhiyuan/copilot-api/blob/88840ed80000635902b90a35989b1e795d289fdf/src/services/copilot/create-messages.ts#L110-L116
 * - https://github.com/caozhiyuan/copilot-api/blob/88840ed80000635902b90a35989b1e795d289fdf/src/services/copilot/create-chat-completions.ts#L45-L61
 */
const UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY = new Set(['claude-opus-4-8']);

const space = defineCopilotOpFacts<'anthropicMessages'>();

export const setClaudeAgentHeadersStage = space.defineStage({
  name: 'copilot:anthropic-messages:set-claude-agent-headers',
  through: {
    request: {
      needs: { payload: required, model: required, 'copilot.headers': required },
      provides: { 'copilot.headers': required },
    },
  },
  execute: async (facts, scope) => {
    if (UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY.has(facts.model.id)) {
      return await scope.next(facts);
    }

    const { safetyIdentifier, sessionId } = parseUserIdMetadata(facts.payload.body.metadata?.user_id ?? undefined);
    if (!safetyIdentifier || !sessionId) {
      return await scope.next(facts);
    }

    let headers = setHeader(facts['copilot.headers'], 'x-interaction-type', 'messages-proxy');
    headers = setHeader(headers, 'openai-intent', 'messages-proxy');
    headers = setHeader(headers, 'user-agent', CLAUDE_AGENT_USER_AGENT);
    headers = setHeader(headers, 'copilot-integration-id', '');

    return await scope.next({
      ...facts,
      'copilot.headers': headers,
    });
  },
});
