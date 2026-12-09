import { claudeCodeRateLimitedUntil } from '../../../../quota.ts';
import {
  readClaudeCodeUpstreamState,
  type ClaudeCodeAccountCredential,
} from '../../../../state.ts';
import { claudeCodeSynthetic429, claudeCodeSynthetic503 } from '../lib/errors.ts';
import {
  defineStep,
  optional,
  required,
  service,
  type Err,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import {
  abortedErrorResponse,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationError,
  type UpstreamModel,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Reads fresh credential state once per request and enforces active-account
// and cached-quota gates ahead of mimicry and OAuth token acquisition.
export const claudeCodeGateAccountStage = defineStep({
  name: 'claude-code:anthropic-messages:gate-account',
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
    response: required<Err<OperationError<AnthropicErrorBody>>>(),
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    'outbound.http.dialStartedAt': optional<number>(),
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
