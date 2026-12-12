// Gateway-managed ChatGPT credential state persistence in upstreams.state_json.
// Writes happen via UpstreamRepo.saveState, which read-modify-writes the row
// and replays the mutator whenever a concurrent writer wins.

import type { UpstreamStateRepo } from '@floway-dev/upstream';
import {
  findChatGPTAccountIndex,
  readChatGPTUpstreamState,
  replaceChatGPTAccount,
  type ChatGPTAccountCredential,
} from '@floway-dev/upstream-chatgpt-shared';

export {
  assertChatGPTUpstreamState,
  findChatGPTAccountIndex,
  readChatGPTUpstreamState,
  replaceChatGPTAccount,
  type ChatGPTAccessTokenEntry,
  type ChatGPTAccountCredential,
  type ChatGPTQuotaSnapshot,
  type ChatGPTQuotaSnapshotEntryMap,
  type ChatGPTQuotaSnapshotMap,
  type ChatGPTUpstreamState,
} from '@floway-dev/upstream-chatgpt-shared';

// State-transition writes for both planes. The operator-facing refresh handler
// in the gateway delegates to these so the provider owns its own state writes,
// and the data plane's createChatGPTUpstream routes the same fields through the
// same helpers. The control plane no-ops on a missing account rather than
// throw, matching the refresh contract that a state slot it cannot address
// should be left alone (saveState skips the write when the mutator returns
// state unchanged), while the data plane passes onMissing:'throw' so a lost
// credential fails loudly instead of silently persisting nothing.

// Shared state-write scaffold: stamps state_updated_at on every successful
// account patch and no-ops on a missing account, so the transitions below
// can't silently drop the write timestamp or address a state slot they can't
// find. Pass { onMissing: 'throw' } to fail loudly on a missing account.
const updateChatGPTAccountState = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
  stamp: string,
  patch: (account: ChatGPTAccountCredential) => ChatGPTAccountCredential,
  options?: { onMissing: 'noop' | 'throw' },
): Promise<void> => {
  await repo.saveState(upstreamId, current => {
    const state = readChatGPTUpstreamState(current);
    const idx = findChatGPTAccountIndex(state, accountId);
    if (idx < 0) {
      if (options?.onMissing === 'throw') {
        throw new TypeError(`ChatGPT upstream ${upstreamId} state has no credential for account ${accountId}`);
      }
      return current;
    }
    return replaceChatGPTAccount(state, idx, account => ({ ...patch(account), state_updated_at: stamp }));
  });
};

export const persistChatGPTRefreshTokenRotation = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
  newRefreshToken: string,
  options?: { onMissing: 'noop' | 'throw' },
): Promise<void> => {
  // OpenAI rotates the refresh_token on every /oauth/token call. Stamped
  // before the write so a replay against a winning sibling produces the same
  // document rather than a later timestamp.
  const rotatedAt = new Date().toISOString();
  await updateChatGPTAccountState(repo, upstreamId, accountId, rotatedAt, account => ({
    ...account,
    refresh_token: newRefreshToken,
  }), options);
};

export const persistChatGPTRefreshFailure = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
  message: string,
): Promise<void> => {
  return await persistChatGPTTerminalState(repo, upstreamId, accountId, 'refresh_failed', message);
};

export const persistChatGPTTerminalState = async (
  repo: UpstreamStateRepo,
  upstreamId: string,
  accountId: string | null,
  state: 'session_terminated' | 'refresh_failed',
  message: string,
  options?: { onMissing: 'noop' | 'throw' },
): Promise<void> => {
  // Stamped before the write so a replay against a winning sibling produces the same
  // document rather than a later timestamp.
  const flippedAt = new Date().toISOString();
  await updateChatGPTAccountState(repo, upstreamId, accountId, flippedAt, account => {
    // Clear any cached access token on the terminal flip — once the
    // credential is dead the cached token is dead too, and leaving it would
    // confuse the dashboard's status panel.
    return {
      ...account,
      state,
      state_message: message,
      accessToken: null,
    };
  }, options);
};
