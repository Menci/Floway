import { claudeCodeRateLimitedUntil } from '../../../../quota.ts';
import { readClaudeCodeUpstreamState } from '../../../../state.ts';
import {
  claudeCodeSpace,
  type ClaudeCodeRequest,
  type ClaudeCodeResponse,
} from '../../../space.ts';
import { claudeCodeSynthetic429, claudeCodeSynthetic503 } from '../lib/errors.ts';
import {
  optional,
  required,
  type Step,
} from '@floway-dev/pipeline';
import {
  abortedErrorResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

// Reads fresh credential state once per request and enforces active-account
// and cached-quota gates ahead of mimicry and OAuth token acquisition.
export const claudeCodeGateAccountStage: Step<
  ClaudeCodeRequest,
  ClaudeCodeResponse,
  UpstreamServices
> = claudeCodeSpace.stage.step({
  name: 'claude-code:anthropic-messages:gate-account',
  request: {
    needs: {
      upstream: required,
      model: required,
    },
    provides: {
      'claudeCode.account': required,
    },
  },
  shortCircuit: {
    response: required,
    'outbound.http.head': required,
    'outbound.http.dialStartedAt': optional,
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      return abortedErrorResponse(scope.signal);
    }

    const fresh = await scope.services.repo.upstreams.getById(req.upstream.id);
    if (!fresh) throw new Error(`Claude Code upstream ${req.upstream.id} disappeared mid-request`);
    const account = readClaudeCodeUpstreamState(fresh.state).accounts[0];

    if (account.state !== 'active') {
      return claudeCodeSynthetic503(
        `Claude Code account is ${account.state}: ${account.stateMessage}`,
      );
    }

    const now = new Date();
    const resetIso = claudeCodeRateLimitedUntil(account.quotaSnapshot, now.getTime(), req.model.upstreamModelId);
    if (resetIso !== null) {
      return claudeCodeSynthetic429(
        `Claude Code upstream rate-limited until ${resetIso}`,
        resetIso,
        now,
      );
    }

    return await scope.next({
      ...req,
      'claudeCode.account': account,
    });
  },
});
