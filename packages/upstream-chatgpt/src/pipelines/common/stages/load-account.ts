import { isChatGPTAccessTokenUsable } from '../../../access-token.ts';
import type { ChatGPTAccountCredential } from '../../../state.ts';
import {
  chatgptOpSpaces,
  type ChatGPTOp,
  type ChatGPTOpRequest,
} from '../../space.ts';
import {
  chatgptSynthetic503,
  readChatGPTActiveAccount,
} from '../lib/codex-request.ts';
import {
  optional,
  required,
  type Step,
} from '@floway-dev/pipeline';
import {
  abortedErrorResponse,
  UPSTREAM_OPS,
  type UpstreamResponse,
  type UpstreamServices,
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
const defineChatGPTLoadAccountStage = <Op extends ChatGPTOp>(
  op: Op,
): Step<ChatGPTOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  chatgptOpSpaces[op].stage.step({
    name: `chatgpt:${UPSTREAM_OPS[op].slug}:load-account`,
    request: {
      needs: {
        upstream: required,
      },
      provides: {
        'chatgpt.account': required,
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

export type ChatGPTLoadAccountStageMap = {
  readonly [Op in ChatGPTOp]: Step<ChatGPTOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>;
};

export const chatgptLoadAccountStages: ChatGPTLoadAccountStageMap = Object.freeze({
  openaiResponses: defineChatGPTLoadAccountStage('openaiResponses'),
  openaiResponsesCompact: defineChatGPTLoadAccountStage('openaiResponsesCompact'),
  alphaSearch: defineChatGPTLoadAccountStage('alphaSearch'),
  openaiImagesGenerations: defineChatGPTLoadAccountStage('openaiImagesGenerations'),
  openaiImagesEdits: defineChatGPTLoadAccountStage('openaiImagesEdits'),
});
