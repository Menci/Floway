import type { ClaudeCodeAccountCredential } from '../state.ts';
import { defineSpace } from '@floway-dev/pipeline';
import type {
  UpstreamRequest,
  UpstreamResponse,
  UpstreamServices,
} from '@floway-dev/upstream';

// Internal Claude Code Anthropic Messages space carrying the preloaded account
// snapshot from preflight gating to OAuth token lease acquisition.
export interface ClaudeCodeRequest extends UpstreamRequest<'anthropicMessages'> {
  'claudeCode.account': ClaudeCodeAccountCredential;
}

export type ClaudeCodeResponse = UpstreamResponse<'anthropicMessages'>;

export const claudeCodeSpace = defineSpace<
  ClaudeCodeRequest,
  ClaudeCodeResponse,
  UpstreamServices
>();
