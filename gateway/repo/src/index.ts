import type { Repo } from './types.ts';

let _repo: Repo | null = null;

export function initRepo(repo: Repo): void {
  _repo = repo;
}

export function getRepo(): Repo {
  if (!_repo) throw new Error('Repo not initialized — call initRepo() first');
  return _repo;
}

export { groupNameKey } from './group-names.ts';
export {
  cloneStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesSnapshot,
  compareOpenAIResponsesItemsByFreshness,
  scopedOpenAIResponsesKey,
} from './openai-responses/clone.ts';
export {
  createOpenAIResponsesContentHasher,
  type OpenAIResponsesContentHasher,
} from './openai-responses/hash.ts';
export {
  OPENAI_RESPONSES_REFRESH_GRANULARITY_MS,
  openaiResponsesStateCutoff,
  quantizeOpenAIResponsesRefreshedAt,
} from './openai-responses/retention.ts';
export { usageHourAt } from './quota-usage.ts';
export { SEED_ADMIN_USER_ID } from './seed-admin.ts';
export {
  deriveServerSecretSubkey,
  generateServerSecret,
  parseServerSecret,
  type ServerSecretDomain,
} from './server-secret.ts';
export { SPILLED_FILE_STAGE_GRACE_MS } from './spilled-files-policy.ts';
export { SqlRepo } from './sql.ts';
export {
  type OverviewBucket,
  overviewBucketId,
  overviewBucketKey,
} from './monitoring/bucket-sql.ts';
export type {
  ApiKey,
  BackoffRow,
  CatalogUpstreamRow,
  ClientSettingsRecord,
  ClientSettingsRepo,
  ExpirationDomain,
  ExpirationSweepCompletion,
  ExternalIdentity,
  Group,
  ModelAliasesRepo,
  ModelAliasRecord,
  Passkey,
  PerformanceSliceQuery,
  ProxyDialBackoffPolicy,
  ProxyRecord,
  QuotaRevision,
  QuotaUsageWindow,
  Repo,
  ResolvedUpstreamModelMatch,
  ScheduledMaintenanceRepo,
  SingleSignOnSettings,
  SiteSettings,
  StoredOpenAIResponsesItem,
  StoredOpenAIResponsesSnapshot,
  StoredPluginEvaluation,
  StoredPluginRecord,
  StoredPluginServerStatus,
  StoredUpstreamMeta,
  StoredUpstreamRecord,
  StoredUpstreamResponsesState,
  UpstreamCatalogFilter,
  UpstreamModelEntry,
  UpstreamModelsCacheState,
  UpstreamModelsWritePayload,
  UpstreamResponsesStateBackend,
  UpstreamResponsesStateMatch,
  UpstreamResponsesStateRepo,
  UsageCharge,
  UsageSettlement,
  User,
  UserDirectory,
  UserPreferencesRepo,
  UserQuotasRepo,
} from './types.ts';
export { serializeStoredConfig, serializeStoredState } from './upstreams/json.ts';
export {
  parseUpstreamHue,
  parseUpstreamKind,
} from './upstreams/parse.ts';
export {
  chargeUserQuota,
  quotaChargeForMetrics,
  quotaProgress,
  USER_QUOTA_CODE,
  USER_QUOTA_MESSAGE,
} from './user-quotas/accounting.ts';
export {
  createQuotaSchema,
  quotaIdSchema,
  quotaPolicySchema,
  quotaRecordSchema,
  quotaResetSchema,
  type QuotaPolicy,
  type QuotaRecord,
  type QuotaReset,
} from './user-quotas/schema.ts';
