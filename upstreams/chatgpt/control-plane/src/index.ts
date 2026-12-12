import { z } from 'zod';

import {
  chatgptImportExchangeBody,
  chatgptImportPreviewBody,
  chatgptOAuthAuthorizeUrlBody,
  chatgptOAuthRefreshBody,
  chatgptRateLimitResetConsumeBody,
  chatgptRateLimitResetCreditsBody,
  createChatGPTControlPlaneRoutes,
} from './routes.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import {
  assertChatGPTUpstreamRecord,
  assertChatGPTUpstreamState,
  chatgptUpstreamRegistration,
  getChatGPTQuota,
  patchChatGPTIdentityMetadata,
  type ChatGPTAccountCredential,
  type ChatGPTAccountIdentity,
  type ChatGPTQuotaSnapshot,
  type ChatGPTQuotaSnapshotMap,
  type ChatGPTRateLimitResetCredit,
  type ChatGPTRateLimitResetCredits,
  type ChatGPTUpstreamConfig as StoredChatGPTUpstreamConfig,
} from '@floway-dev/upstream-chatgpt';
import {
  cloneValue,
  defineUpstreamControlPlanePlugin,
  hasSecret,
  type DashboardUpstreamRecordBase,
} from '@floway-dev/upstream-control-plane';

export {
  chatgptImportExchangeBody,
  chatgptImportPreviewBody,
  chatgptOAuthAuthorizeUrlBody,
  chatgptOAuthRefreshBody,
  chatgptRateLimitResetConsumeBody,
  chatgptRateLimitResetCreditsBody,
};
export type {
  ChatGPTQuotaSnapshot,
  ChatGPTQuotaSnapshotMap,
  ChatGPTRateLimitResetCredit,
  ChatGPTRateLimitResetCredits,
};

export type ChatGPTUpstreamConfig = Omit<StoredChatGPTUpstreamConfig, 'accounts'> & {
  accounts: ChatGPTAccountIdentity[];
};

export type ChatGPTAccessTokenSummary = Omit<
  NonNullable<ChatGPTAccountCredential['accessToken']>,
  'token'
> & {
  token?: string;
};

export type ChatGPTAccountCredentialState = Pick<
  ChatGPTAccountCredential,
  'chatgptAccountId' | 'state' | 'state_message' | 'state_updated_at'
> & {
  accessToken?: ChatGPTAccessTokenSummary | null;
  refresh_token?: string | null;
  refresh_token_set?: boolean;
};

export interface ChatGPTUpstreamState {
  accounts: ChatGPTAccountCredentialState[];
}

export type ChatGPTQuotaProjection = {
  chatgpt_quota?: ChatGPTQuotaSnapshotMap | null;
};

export type ChatGPTDashboardUpstreamRecord = DashboardUpstreamRecordBase & {
  kind: 'chatgpt';
  config: ChatGPTUpstreamConfig;
  state: ChatGPTUpstreamState;
  chatgpt_quota?: ChatGPTQuotaSnapshotMap | null;
};

export const chatgptControlPlanePlugin = defineUpstreamControlPlanePlugin<ChatGPTDashboardUpstreamRecord>()({
  kind: 'chatgpt',
  runtime: chatgptUpstreamRegistration,
  createBodyFields: {
    config: z.unknown(),
    state: z.unknown().exactOptional(),
  },
  normalizeConfig: record => {
    assertChatGPTUpstreamRecord(record);
    return record.config;
  },
  mergeConfigPatch: (existing, patch) => {
    assertChatGPTUpstreamRecord(existing);
    return patchChatGPTIdentityMetadata(existing.config, patch);
  },
  validateCreateState: raw => {
    const state = raw ?? null;
    assertChatGPTUpstreamState(state);
    return state;
  },
  normalizeImportState: raw => {
    if (raw === null || raw === undefined) {
      throw new Error('chatgpt upstream is missing state — re-export with current code');
    }
    assertChatGPTUpstreamState(raw);
    return raw;
  },
  serializeRedacted: (base, upstream) => {
    assertChatGPTUpstreamRecord(upstream);
    assertChatGPTUpstreamState(upstream.state);
    const state = {
      accounts: upstream.state.accounts.map(account => ({
        chatgptAccountId: account.chatgptAccountId,
        state: account.state,
        ...(account.state_message !== undefined ? { state_message: account.state_message } : {}),
        state_updated_at: account.state_updated_at,
        refresh_token_set: hasSecret(account.refresh_token),
        // The bearer stays server-only; its timing is what lets the dashboard
        // explain why a credential is or is not usable right now. Mirrors what
        // the Claude Code serializer exposes for the same reason.
        accessToken: account.accessToken === null
          ? null
          : { expiresAt: account.accessToken.expiresAt, refreshedAt: account.accessToken.refreshedAt },
      })),
    };
    return { ...base, kind: 'chatgpt' as const, config: cloneValue(upstream.config), state };
  },
  serializeFull: (base, upstream) => {
    assertChatGPTUpstreamRecord(upstream);
    assertChatGPTUpstreamState(upstream.state);
    return { ...base, kind: 'chatgpt' as const, config: cloneValue(upstream.config), state: cloneValue(upstream.state) };
  },
  serializeBlueprint: base => ({
    ...base,
    kind: 'chatgpt' as const,
    config: { accounts: [] as ChatGPTAccountIdentity[] },
    state: { accounts: [] as ChatGPTAccountCredential[] },
  }),
  projectResponse: async (record, { includeQuota }): Promise<ChatGPTQuotaProjection> => {
    if (!includeQuota) return {};
    assertChatGPTUpstreamRecord(record);
    return {
      chatgpt_quota: await getChatGPTQuota(getRepo().upstreams, record.id, record.config.accounts[0].chatgptAccountId),
    };
  },
  createRoutes: createChatGPTControlPlaneRoutes,
});

export type ChatGPTControlPlaneRoutes = ReturnType<typeof createChatGPTControlPlaneRoutes>;
