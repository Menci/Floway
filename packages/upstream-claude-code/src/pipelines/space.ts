import type { ClaudeCodeAccountCredential } from '../state.ts';
import { upstreamOpSpaces } from '@floway-dev/upstream';

// Internal Claude Code Anthropic Messages space carrying the preloaded account
// snapshot from preflight gating to OAuth token lease acquisition.
interface ClaudeCodeRequestExtension {
  'claudeCode.account': ClaudeCodeAccountCredential;
}

export const claudeCodeSpace = upstreamOpSpaces.anthropicMessages.extend<ClaudeCodeRequestExtension>();
