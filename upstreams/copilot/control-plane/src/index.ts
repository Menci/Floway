import { z } from 'zod';

import {
  copilotOAuthDeviceLoginPollBody,
  copilotOAuthDeviceLoginStartBody,
  copilotQuotaBody,
  createCopilotControlPlaneRoutes,
} from './routes.ts';
import {
  cloneValue,
  defineUpstreamControlPlanePlugin,
  hasSecret,
  type DashboardUpstreamRecordBase,
} from '@floway-dev/upstream-control-plane';
import {
  assertCopilotUpstreamRecord,
  assertCopilotUpstreamState,
  copilotUpstreamRegistration,
  parseCopilotUpstreamConfig,
  readCopilotUpstreamState,
  type CopilotQuotaSnapshotEntry,
  type CopilotSeatEntry as StoredCopilotSeatEntry,
  type CopilotUpstreamConfig as StoredCopilotUpstreamConfig,
  type CopilotUpstreamState as StoredCopilotUpstreamState,
} from '@floway-dev/upstream-copilot';

export { copilotOAuthDeviceLoginPollBody, copilotOAuthDeviceLoginStartBody, copilotQuotaBody };

export type CopilotUser = StoredCopilotUpstreamConfig['user'];

export type CopilotUpstreamConfig = Omit<StoredCopilotUpstreamConfig, 'githubToken'> & {
  githubToken?: string;
  githubTokenSet?: boolean;
};

export interface CopilotUpstreamState {
  copilotToken: { baseUrl: string } | null;
  // Upstream-owned identifiers with no secret in them, so the slot crosses
  // whole, like the quota snapshot below it.
  seat: StoredCopilotSeatEntry | null;
  // The quota snapshot is upstream-owned numbers with no secret in it, so
  // unlike the token beside it there is nothing to redact and it crosses
  // whole. Whichever source saw the seat last wrote it: the data plane
  // harvests one off every response, and an explicit refresh writes the same
  // shape.
  quotaSnapshot: CopilotQuotaSnapshotEntry | null;
}

export type CopilotDashboardUpstreamRecord = DashboardUpstreamRecordBase & {
  kind: 'copilot';
  config: CopilotUpstreamConfig;
  state: CopilotUpstreamState | StoredCopilotUpstreamState | null;
};

export const copilotControlPlanePlugin = defineUpstreamControlPlanePlugin<CopilotDashboardUpstreamRecord>()({
  kind: 'copilot',
  runtime: copilotUpstreamRegistration,
  createBodyFields: {
    // Copilot carries OAuth-derived credentials populated via the device-login
    // poll helper before Save. `state` is accepted as an opaque payload and
    // narrowed by `validateCreateState`.
    config: z.unknown(),
    state: z.unknown().exactOptional(),
  },
  normalizeConfig: record => parseCopilotUpstreamConfig(
    record.config,
    (field, expected) => new Error(`Malformed copilot upstream config: ${field} must be ${expected}`),
  ),
  normalizeImportConfig: record => parseCopilotUpstreamConfig(
    record.config,
    (field, expected) => new Error(`${field} must be ${expected}`),
  ),
  mergeConfigPatch: () => {
    throw new Error('Use POST /api/upstreams/copilot/oauth/device-login/poll to update copilot credentials');
  },
  validateCreateState: raw => {
    const state = raw ?? null;
    readCopilotUpstreamState(state);
    return state;
  },
  serializeRedacted: (base, upstream) => {
    const { config } = assertCopilotUpstreamRecord(upstream);
    let state: CopilotUpstreamState | null = null;
    if (upstream.state !== null) {
      assertCopilotUpstreamState(upstream.state);
      state = {
        copilotToken: upstream.state.copilotToken === null ? null : { baseUrl: upstream.state.copilotToken.baseUrl },
        seat: upstream.state.seat ?? null,
        // The whole snapshot is upstream-owned numbers with no secret in it, so
        // it round-trips verbatim. Rows written before the slot existed carry
        // no key at all -- the same absent-is-null boundary the state reader
        // applies.
        quotaSnapshot: upstream.state.quotaSnapshot ?? null,
      };
    }
    return {
      ...base,
      kind: 'copilot' as const,
      config: { githubHost: config.githubHost, user: cloneValue(config.user), githubTokenSet: hasSecret(config.githubToken) },
      state,
    };
  },
  serializeFull: (base, upstream) => {
    const record = assertCopilotUpstreamRecord(upstream);
    if (record.state !== null) assertCopilotUpstreamState(record.state);
    return {
      ...base,
      kind: 'copilot' as const,
      config: cloneValue(record.config),
      state: cloneValue(record.state),
    };
  },
  serializeBlueprint: base => ({
    ...base,
    kind: 'copilot' as const,
    config: { githubHost: 'github.com', githubToken: '', user: { login: '', avatar_url: '', name: null, id: 0 } } satisfies StoredCopilotUpstreamConfig,
    state: null,
  }),
  createRoutes: createCopilotControlPlaneRoutes,
});

export type CopilotControlPlaneRoutes = ReturnType<typeof createCopilotControlPlaneRoutes>;
