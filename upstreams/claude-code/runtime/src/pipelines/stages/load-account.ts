import { claudeCodeSynthetic429, claudeCodeSynthetic503 } from '../lib/errors.ts';
import {
  defineStep,
  required,
  service,
  type Err,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBodyEx } from '@floway-dev/protocols/anthropic-messages';
import {
  abortedError,
  type OperationError,
  type UpstreamModel,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';
import {
  readClaudeCodeUpstreamState,
  type ClaudeCodeAccountCredential,
} from '@floway-dev/upstream-claude-code-shared';
import { claudeCodeRateLimitedUntil } from '@floway-dev/upstream-claude-code-shared';

// Reads fresh credential state once per request and enforces active-account
// and cached-quota gates ahead of mimicry and OAuth token acquisition.
export const claudeCodeLoadAccountStage = defineStep({
  name: 'claude-code:load-account',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
    provides: {
      'claudeCode.account': required<ClaudeCodeAccountCredential>(),
    },
  },
  shortCircuit: {
    response: required<Err<OperationError<AnthropicErrorBodyEx>>>(),
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      return { response: abortedError(scope.signal) };
    }

    const fresh = await scope.services.repo.upstreams.getById(req.upstream.id);
    if (!fresh) throw new Error(`Claude Code upstream ${req.upstream.id} disappeared mid-request`);
    const account = readClaudeCodeUpstreamState(fresh.state).accounts[0];

    if (account.state !== 'active') {
      return {
        response: claudeCodeSynthetic503(
          `Claude Code account is ${account.state}: ${account.stateMessage}`,
        ),
      };
    }

    const now = new Date();
    const resetIso = claudeCodeRateLimitedUntil(account.quotaSnapshot, now.getTime(), req.model.upstreamModelId);
    if (resetIso !== null) {
      return {
        response: claudeCodeSynthetic429(
          `Claude Code upstream rate-limited until ${resetIso}`,
          resetIso,
          now,
        ),
      };
    }

    return await scope.next({
      ...req,
      'claudeCode.account': account,
    });
  },
});
