import { z } from 'zod';

import {
  claudeCodeOAuthAuthorizeUrlBody,
  claudeCodeOAuthExchangeBody,
  claudeCodeOAuthRefreshBody,
  claudeCodeProbeBody,
  claudeCodeSetupTokenAuthorizeUrlBody,
  claudeCodeSetupTokenExchangeBody,
  createClaudeCodeControlPlaneRoutes,
} from './routes.ts';
import {
  assertClaudeCodeUpstreamRecord,
  assertClaudeCodeUpstreamState,
  claudeCodeUpstreamRegistration,
  readClaudeCodeUpstreamState,
  type ClaudeCodeAccessTokenEntry,
  type ClaudeCodeAccountCredential,
  type ClaudeCodeAccountIdentity,
  type ClaudeCodeQuotaSnapshot,
  type ClaudeCodeQuotaSnapshotEntry as StoredClaudeCodeQuotaSnapshotEntry,
  type ClaudeCodeQuotaWindow,
  type ClaudeCodeUpstreamConfig as StoredClaudeCodeUpstreamConfig,
  type ClaudeCodeUsageProbeSnapshotEntry,
} from '@floway-dev/upstream-claude-code';
import {
  cloneValue,
  defineUpstreamControlPlanePlugin,
  hasSecret,
  type DashboardUpstreamRecordBase,
} from '@floway-dev/upstream-control-plane';

export {
  claudeCodeOAuthAuthorizeUrlBody,
  claudeCodeOAuthExchangeBody,
  claudeCodeOAuthRefreshBody,
  claudeCodeProbeBody,
  claudeCodeSetupTokenAuthorizeUrlBody,
  claudeCodeSetupTokenExchangeBody,
};
export type { ClaudeCodeQuotaWindow };

export type ClaudeCodeUpstreamConfig = Omit<StoredClaudeCodeUpstreamConfig, 'accounts'> & {
  accounts: ClaudeCodeAccountIdentity[];
};

export type ClaudeCodeAccessTokenSummary = Omit<ClaudeCodeAccessTokenEntry, 'token'> & {
  token?: string;
};

export type ClaudeCodeQuotaSnapshotData = ClaudeCodeQuotaSnapshot;
export type ClaudeCodeQuotaSnapshotEntry = StoredClaudeCodeQuotaSnapshotEntry;

export type ClaudeCodeAccountCredentialSummary = Pick<
  ClaudeCodeAccountCredential,
  'accountUuid' | 'state' | 'stateMessage' | 'stateUpdatedAt' | 'tokenKind'
> & {
  refreshToken?: string | null;
  refreshTokenSet?: boolean;
  accessToken: ClaudeCodeAccessTokenSummary | null;
  quotaSnapshot: ClaudeCodeQuotaSnapshotEntry | null;
  usageProbeSnapshot: ClaudeCodeUsageProbeSnapshotEntry | null;
};

export interface ClaudeCodeUpstreamState {
  accounts: ClaudeCodeAccountCredentialSummary[];
}

export type ClaudeCodeDashboardUpstreamRecord = DashboardUpstreamRecordBase & {
  kind: 'claude-code';
  config: ClaudeCodeUpstreamConfig;
  state: ClaudeCodeUpstreamState;
};

export const claudeCodeControlPlanePlugin = defineUpstreamControlPlanePlugin<ClaudeCodeDashboardUpstreamRecord>()({
  kind: 'claude-code',
  runtime: claudeCodeUpstreamRegistration,
  createBodyFields: {
    config: z.unknown(),
    state: z.unknown().exactOptional(),
  },
  normalizeConfig: record => {
    assertClaudeCodeUpstreamRecord(record);
    return record.config;
  },
  mergeConfigPatch: () => {
    throw new Error('Use POST /api/upstreams/claude-code/oauth/exchange to update claude-code credentials');
  },
  validateCreateState: raw => {
    const state = raw ?? null;
    readClaudeCodeUpstreamState(state);
    return state;
  },
  normalizeImportState: raw => {
    if (raw === null || raw === undefined) {
      throw new Error('claude-code upstream is missing state — re-export with current code');
    }
    assertClaudeCodeUpstreamState(raw);
    return raw;
  },
  serializeRedacted: (base, upstream) => {
    assertClaudeCodeUpstreamRecord(upstream);
    assertClaudeCodeUpstreamState(upstream.state);
    const state = {
      accounts: upstream.state.accounts.map(account => ({
        accountUuid: account.accountUuid,
        tokenKind: account.tokenKind,
        state: account.state,
        ...(account.stateMessage !== undefined ? { stateMessage: account.stateMessage } : {}),
        stateUpdatedAt: account.stateUpdatedAt,
        refreshTokenSet: hasSecret(account.refreshToken),
        accessToken: account.accessToken === null
          ? null
          : { expiresAt: account.accessToken.expiresAt, refreshedAt: account.accessToken.refreshedAt },
        quotaSnapshot: cloneValue(account.quotaSnapshot),
        usageProbeSnapshot: cloneValue(account.usageProbeSnapshot),
      })),
    };
    return { ...base, kind: 'claude-code' as const, config: cloneValue(upstream.config), state };
  },
  serializeFull: (base, upstream) => {
    assertClaudeCodeUpstreamRecord(upstream);
    assertClaudeCodeUpstreamState(upstream.state);
    return { ...base, kind: 'claude-code' as const, config: cloneValue(upstream.config), state: cloneValue(upstream.state) };
  },
  serializeBlueprint: base => ({
    ...base,
    kind: 'claude-code' as const,
    config: { accounts: [] as ClaudeCodeAccountIdentity[] },
    state: { accounts: [] as ClaudeCodeAccountCredential[] },
  }),
  createRoutes: createClaudeCodeControlPlaneRoutes,
});

export type ClaudeCodeControlPlaneRoutes = ReturnType<typeof createClaudeCodeControlPlaneRoutes>;
