import { isChatGPTAccessTokenUsable } from '../../../access-token.ts';
import type { ChatGPTAccountCredential } from '../../../state.ts';
import {
  chatgptSynthetic503,
  readChatGPTActiveAccount,
  type ChatGPTActiveAccount,
} from '../lib/codex-request.ts';
import {
  defineStep,
  optional,
  required,
  service,
  type Err,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  abortedErrorResponse,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationError,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const unusableAccessOnlyReason = (account: ChatGPTAccountCredential): string | null => {
  if (account.refresh_token !== null) return null;
  if (account.accessToken !== null && isChatGPTAccessTokenUsable(account.accessToken, false)) {
    return null;
  }
  if (account.accessToken !== null && account.accessToken.expiresAt !== null && account.accessToken.expiresAt <= Date.now()) {
    return 'ChatGPT access token has expired and cannot be refreshed; re-import the credential';
  }
  return 'ChatGPT access-only credential has no usable access token; re-import the credential';
};

// Reads fresh credential state once per request and enforces active-state and
// access-only usability gates ahead of payload shaping and OAuth acquisition.
export const chatgptLoadAccountStage = defineStep({
  name: 'chatgpt:load-account',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
    },
    provides: {
      'chatgpt.account': required<ChatGPTActiveAccount>(),
    },
  },
  shortCircuit: {
    response: required<Err<OperationError<OpenAIErrorBody>>>(),
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    'outbound.http.dialStartedAt': optional<number>(),
  },
  execute: async (req, scope) => {
    if (scope.signal.aborted) {
      return abortedErrorResponse(scope.signal);
    }

    const activeAccount = await readChatGPTActiveAccount(scope.services.repo.upstreams, req.upstream);
    const { account } = activeAccount;

    if (account.state !== 'active') {
      return chatgptSynthetic503(`ChatGPT upstream is ${account.state}`);
    }

    const accessOnlyFailure = unusableAccessOnlyReason(account);
    if (accessOnlyFailure !== null) {
      return chatgptSynthetic503(accessOnlyFailure);
    }

    return await scope.next({
      ...req,
      'chatgpt.account': activeAccount,
    });
  },
});
