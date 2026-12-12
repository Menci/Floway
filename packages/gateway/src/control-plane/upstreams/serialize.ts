import type {
  BlueprintSerializedUpstreamRecord,
  FullSerializedUpstreamRecord,
  RedactedSerializedUpstreamRecord,
} from './types.ts';
import { optionDefaultsForKind } from '../../upstreams/registry.ts';
import type { ProxyFallbackEntry, UpstreamKind, UpstreamModelConfig, UpstreamOptionOverrides, UpstreamRecord } from '@floway-dev/upstream';
import { assertAzureUpstreamRecord } from '@floway-dev/upstream-azure';
import { assertChatGPTUpstreamRecord, assertChatGPTUpstreamState } from '@floway-dev/upstream-chatgpt';
import { assertClaudeCodeUpstreamRecord, assertClaudeCodeUpstreamState } from '@floway-dev/upstream-claude-code';
import { assertCopilotUpstreamRecord, assertCopilotUpstreamState } from '@floway-dev/upstream-copilot';
import { assertCustomUpstreamRecord } from '@floway-dev/upstream-custom';
import { assertKimiCodeUpstreamRecord, readKimiCodeUpstreamState } from '@floway-dev/upstream-kimi-code';
import { assertOllamaUpstreamRecord, readOllamaUpstreamState } from '@floway-dev/upstream-ollama';
import { assertVertexUpstreamRecord, readVertexUpstreamState } from '@floway-dev/upstream-vertex';

export type { FullSerializedUpstreamRecord } from './types.ts';

const clone = <T>(value: T): T => structuredClone(value);
const hasSecret = (value: string | undefined | null): boolean => typeof value === 'string' && value.length > 0;

const serializeBase = (upstream: UpstreamRecord) => ({
  id: upstream.id,
  name: upstream.name,
  enabled: upstream.enabled,
  usage_refresh_interval_minutes: upstream.usageRefreshIntervalMinutes,
  sort_order: upstream.sortOrder,
  created_at: upstream.createdAt,
  updated_at: upstream.updatedAt,
  option_overrides: { ...upstream.optionOverrides },
  option_defaults: optionDefaultsForKind(upstream.kind),
  disabled_public_model_ids: [...upstream.disabledPublicModelIds],
  proxy_fallback_list: upstream.proxyFallbackList.map(entry => entry.colos === undefined
    ? { id: entry.id }
    : { id: entry.id, colos: [...entry.colos] }),
  model_prefix: upstream.modelPrefix === null ? null : clone(upstream.modelPrefix),
  hue: upstream.hue,
});

const stateless = (upstream: UpstreamRecord): null => {
  if (upstream.state !== null) {
    throw new Error(`Upstream ${upstream.id} (${upstream.kind}) must not carry runtime state`);
  }
  return null;
};

export const upstreamRecordToJson = (
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
): RedactedSerializedUpstreamRecord => {
  const base = serializeBase(upstream);
  switch (upstream.kind) {
  case 'custom': {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'custom',
      config: {
        baseUrl: config.baseUrl,
        endpoints: clone(config.endpoints),
        ...(config.pathOverrides !== undefined ? { pathOverrides: clone(config.pathOverrides) } : {}),
        ingressHeadersRules: clone(config.ingressHeadersRules),
        modelsFetch: clone(config.modelsFetch),
        openaiResponsesRetentionSeconds: config.openaiResponsesRetentionSeconds,
        apiKeySet: hasSecret(config.apiKey),
      },
      manual_models: clone([...manualModels]),
      state: stateless(upstream),
    };
  }
  case 'azure': {
    const { config } = assertAzureUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'azure',
      config: { endpoint: config.endpoint, apiKeySet: hasSecret(config.apiKey) },
      manual_models: clone([...manualModels]),
      state: stateless(upstream),
    };
  }
  case 'vertex': {
    const { config } = assertVertexUpstreamRecord(upstream);
    const parsedState = upstream.state === null ? null : readVertexUpstreamState(upstream.state);
    const state = parsedState === null
      ? null
      : { accessToken: parsedState.accessToken === null ? null : { expiresAt: parsedState.accessToken.expiresAt } };
    return {
      ...base,
      kind: 'vertex',
      config: { projectId: config.projectId, location: config.location, credentialsSet: hasSecret(config.credentials) },
      manual_models: clone([...manualModels]),
      state,
    };
  }
  case 'copilot': {
    const { config } = assertCopilotUpstreamRecord(upstream);
    let state: Extract<RedactedSerializedUpstreamRecord, { kind: 'copilot' }>['state'] = null;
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
      kind: 'copilot',
      config: { githubHost: config.githubHost, user: clone(config.user), githubTokenSet: hasSecret(config.githubToken) },
      state,
    };
  }
  case 'chatgpt': {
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
        // the Claude Code branch below exposes for the same reason.
        accessToken: account.accessToken === null
          ? null
          : { expiresAt: account.accessToken.expiresAt, refreshedAt: account.accessToken.refreshedAt },
      })),
    };
    return { ...base, kind: 'chatgpt', config: clone(upstream.config), state };
  }
  case 'claude-code': {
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
        quotaSnapshot: clone(account.quotaSnapshot),
        usageProbeSnapshot: clone(account.usageProbeSnapshot),
      })),
    };
    return { ...base, kind: 'claude-code', config: clone(upstream.config), state };
  }
  case 'kimi-code': {
    const { config } = assertKimiCodeUpstreamRecord(upstream);
    return { ...base, kind: 'kimi-code', config: { region: config.region, apiKeySet: hasSecret(config.apiKey) }, state: upstream.state === null ? null : readKimiCodeUpstreamState(upstream.state) };
  }
  case 'ollama': {
    const { config } = assertOllamaUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'ollama',
      config: { baseUrl: config.baseUrl, cloudUsage: config.cloudUsage, apiKeySet: hasSecret(config.apiKey) },
      manual_models: clone([...manualModels]),
      // The usage probe holds upstream-owned windows and counters with no
      // secret in them, so the slot crosses whole.
      state: upstream.state === null ? null : readOllamaUpstreamState(upstream.state),
    };
  }
  }
};

export const upstreamRecordToFullJson = (
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
): FullSerializedUpstreamRecord => {
  const base = serializeBase(upstream);
  switch (upstream.kind) {
  case 'custom': {
    const record = assertCustomUpstreamRecord(upstream);
    return { ...base, kind: 'custom', config: clone(record.config), manual_models: clone([...manualModels]), state: stateless(upstream) };
  }
  case 'azure': {
    const record = assertAzureUpstreamRecord(upstream);
    return { ...base, kind: 'azure', config: clone(record.config), manual_models: clone([...manualModels]), state: stateless(upstream) };
  }
  case 'vertex': {
    const record = assertVertexUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'vertex',
      config: clone(record.config),
      manual_models: clone([...manualModels]),
      state: upstream.state === null ? null : readVertexUpstreamState(upstream.state),
    };
  }
  case 'copilot': {
    const record = assertCopilotUpstreamRecord(upstream);
    if (record.state !== null) assertCopilotUpstreamState(record.state);
    return { ...base, kind: 'copilot', config: clone(record.config), state: clone(record.state) };
  }
  case 'chatgpt': {
    assertChatGPTUpstreamRecord(upstream);
    assertChatGPTUpstreamState(upstream.state);
    return { ...base, kind: 'chatgpt', config: clone(upstream.config), state: clone(upstream.state) };
  }
  case 'claude-code': {
    assertClaudeCodeUpstreamRecord(upstream);
    assertClaudeCodeUpstreamState(upstream.state);
    return { ...base, kind: 'claude-code', config: clone(upstream.config), state: clone(upstream.state) };
  }
  case 'kimi-code': {
    const { config } = assertKimiCodeUpstreamRecord(upstream);
    return { ...base, kind: 'kimi-code', config: clone(config), state: upstream.state === null ? null : readKimiCodeUpstreamState(upstream.state) };
  }
  case 'ollama': {
    const record = assertOllamaUpstreamRecord(upstream);
    return { ...base, kind: 'ollama', config: clone(record.config), manual_models: clone([...manualModels]), state: upstream.state === null ? null : readOllamaUpstreamState(upstream.state) };
  }
  }
};

const blueprintBase = (kind: UpstreamKind) => ({
  id: '',
  name: '',
  enabled: false,
  usage_refresh_interval_minutes: 0,
  sort_order: 0,
  created_at: '',
  updated_at: '',
  option_overrides: {} as UpstreamOptionOverrides,
  option_defaults: optionDefaultsForKind(kind),
  disabled_public_model_ids: [] as string[],
  proxy_fallback_list: [] as ProxyFallbackEntry[],
  model_prefix: null,
});

export const blueprintUpstreamRecord = (kind: UpstreamKind): BlueprintSerializedUpstreamRecord => {
  const base = blueprintBase(kind);
  switch (kind) {
  case 'copilot':
    return { ...base, kind, config: { githubHost: 'github.com', githubToken: '', user: { login: '', avatar_url: '', name: null, id: 0 } }, state: null };
  case 'custom':
    // A custom upstream starts on the shape most of them have: an
    // OpenAI-compatible chat endpoint whose model catalog the upstream itself
    // publishes. The blueprint is the create form's opening record, so this is
    // the only place a new upstream's starting values are decided.
    return {
      ...base,
      kind,
      config: {
        baseUrl: '',
        apiKey: '',
        endpoints: { openaiChatCompletions: {} },
        ingressHeadersRules: [],
        modelsFetch: { enabled: true, authStyle: 'bearer' },
        openaiResponsesRetentionSeconds: 0,
      },
      manual_models: [],
      state: null,
    };
  case 'azure':
    return { ...base, kind, config: { endpoint: '', apiKey: '' }, manual_models: [], state: null };
  case 'vertex':
    // Global is the endpoint Google recommends for availability.
    // https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed#global-multi-region-and-regional-endpoints
    return { ...base, kind, config: { projectId: '', location: 'global', credentials: '' }, manual_models: [], state: null };
  case 'chatgpt':
    return { ...base, kind, config: { accounts: [] }, state: { accounts: [] } };
  case 'claude-code':
    return { ...base, kind, config: { accounts: [] }, state: { accounts: [] } };
  case 'kimi-code':
    return { ...base, kind, config: { region: 'china', apiKey: '' }, state: null };
  case 'ollama':
    return { ...base, kind, config: { baseUrl: '', apiKey: '', cloudUsage: false }, manual_models: [], state: null };
  }
};
