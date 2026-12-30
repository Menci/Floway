import type { OverviewBucket, OverviewBucketId } from './monitoring/bucket-sql.ts';
import type { AccessPrincipal, AccessRecord, AccessRecordInput } from '@floway-dev/gateway-access-control';
import type { AgentSetupRepository } from '@floway-dev/gateway-agent-setup-shared';
import type {
  AliasSelection,
  AliasTarget,
  AnnouncedMetadata,
  ClientSettingsOverrides,
  ClientSettingsOverrideScope,
  PasskeyDeviceType,
  PerformanceDimensions,
  PerformanceGroupBy,
  PerformanceOverviewFilters,
  PerformanceOverviewGroupBy,
  PerformanceOverviewResult,
  PerformanceQuerySlice,
  PerformanceSample,
  PerformanceMetricsRecord,
  UpstreamMetricRecord,
  UsageOverviewFilters,
  UsageOverviewResult,
  UsageRecord,
  UserPreferences,
  WebSearchBackendName,
  WebSearchConfig,
  WebSearchUsageAction,
  WebSearchUsageRecord,
} from '@floway-dev/gateway-contracts';
import type {
  PluginKvConditionalWriteResult,
  PluginKvIncrementTtlMode,
  PluginStorageListOptions,
  PluginStorageListPage,
} from '@floway-dev/gateway-plugins-shared';
import type { FileStore } from '@floway-dev/platform';
import type {
  ModelKind,
  ModelPrefixConfig,
  UpstreamKind,
  UpstreamModel,
  UpstreamModelConfig,
  UpstreamRecord,
} from '@floway-dev/upstream-shared';

export interface UpstreamModelsCacheError {
  message: string;
  at: number;
  failureCount: number;
}

export interface UpstreamModelsCacheState {
  revision: number | null;
  fetchedAt: number | null;
  lastError: UpstreamModelsCacheError | null;
}

export interface StoredUpstreamMeta {
  id: string;
  kind: UpstreamKind;
  name: string;
  enabled: boolean;
  sortOrder: number;
  hue: number;
}

// Every control-plane edit, reorder, and successful models refresh advances
// `version`; runtime state writes (`saveState`) and refresh failure recordings
// check `version` without advancing it.
export interface StoredUpstreamRecord extends UpstreamRecord {
  version: number;
  modelsCache: UpstreamModelsCacheState;
}

export interface ApiKey {
  id: string;
  userId: number;
  name: string;
  key: string;
  // Hidden server-private key material attached to this API key. Normal CRUD
  // never exposes it; admin data transfer preserves it across deployments.
  serverSecret: string;
  createdAt: string;
  lastUsedAt?: string;
  // null = do not narrow the user's Model.Use grants; an array limits them to
  // these upstreams in this priority order.
  upstreamIds: string[] | null;
  enabled: boolean;
  deletedAt: string | null;
  // null = dump capture disabled; positive integer = seconds of retention.
  dumpRetentionSeconds: number | null;
}

export interface User {
  id: number;
  username: string;
  email: string | null;
  // null = no local password — the user signs in either through a bound
  // ExternalIdentity (OpenID Connect) or, for the seed admin, via the
  // blank-username /auth/login path (ADMIN_KEY match, or the dev-only
  // passwordless shortcut when ADMIN_KEY is unset).
  passwordHash: string | null;
  isAdmin: boolean;
  createdAt: string;
  deletedAt: string | null;
}

export interface Group {
  id: number;
  name: string;
  hue: number;
  createdAt: string;
  deletedAt: string | null;
}

export interface Session {
  id: string;
  userId: number;
  createdAt: string;
  lastSeenAt: string;
  // Null never ends.
  expiresAt: string | null;
}

// One account at an OpenID provider, bound to one Floway user. The binding
// outlives a soft-deleted user, which is what stops a removed person from
// being provisioned again on their next sign-in until it is released.
export interface ExternalIdentity {
  issuer: string;
  subject: string;
  userId: number;
  providerUsername: string;
  idTokenClaims: Record<string, unknown>;
  createdAt: string;
}

// A deleted user whose provider account is still bound, and so still refused.
export interface RemovedExternalUser {
  id: number;
  username: string;
  email: string | null;
  providerUsername: string;
  deletedAt: string;
}

export interface ExternalUserProvision {
  issuer: string;
  subject: string;
  providerUsername: string;
  idTokenClaims: Record<string, unknown>;
  username: string;
  email: string | null;
  defaultKey: Pick<ApiKey, 'id' | 'name' | 'key' | 'serverSecret'>;
  groupIds: readonly number[];
  createdAt: string;
}

export type ExternalUserProvisionResult = 'created' | 'identity-exists' | 'username-taken' | 'email-taken' | 'group-missing';

export interface UsageOverviewQueryOptions {
  actorUserId: number;
  isAdmin: boolean;
  visibleUserIds: readonly number[];
  visibleUpstreams: readonly string[];
  start: string;
  end: string;
  ownedKeysOnly: boolean;
  filters: UsageOverviewFilters;
  bucket: OverviewBucket;
  hourlyBuckets: readonly OverviewBucketId[];
}

export interface PerformanceOverviewQueryOptions {
  actorUserId: number;
  isAdmin: boolean;
  visibleUserIds: readonly number[];
  visibleUpstreams: readonly string[];
  start: string;
  end: string;
  groupBy: PerformanceOverviewGroupBy;
  filters: PerformanceOverviewFilters;
  bucketForHour: (hour: string) => string;
}

export interface PerformanceSliceQuery extends Omit<PerformanceOverviewQueryOptions, 'groupBy' | 'bucketForHour'> {
  dimension: PerformanceGroupBy;
  ownedKeysOnly: boolean;
  bucket: OverviewBucket;
  hourlyBuckets: readonly OverviewBucketId[];
  includeTotals: boolean;
  includeFacets: boolean;
}

export interface ApiKeyRepo {
  list(): Promise<ApiKey[]>;
  // Includes soft-deleted rows so the user_id behind a historical key stays
  // resolvable after the owner rotates or deletes it.
  listIncludingDeleted(): Promise<ApiKey[]>;
  listByUserId(userId: number): Promise<ApiKey[]>;
  // Includes the user's own soft-deleted keys so a rotated key's name still
  // resolves when attributing past usage.
  listByUserIdIncludingDeleted(userId: number): Promise<ApiKey[]>;
  findByRawKey(rawKey: string): Promise<ApiKey | null>;
  getById(id: string): Promise<ApiKey | null>;
  save(key: ApiKey): Promise<void>;
  update(id: string, patch: ApiKeyUpdate): Promise<ApiKey | null>;
  setLastUsedAt(id: string, lastUsedAt: string): Promise<void>;
  softDelete(id: string): Promise<boolean>;
  softDeleteByUserId(userId: number): Promise<number>;
  deleteAll(): Promise<void>;
}

export type ApiKeyUpdate = Partial<Pick<
  ApiKey,
  'name' | 'key' | 'enabled' | 'upstreamIds' | 'dumpRetentionSeconds'
>>;

export interface UserPreferencesRepo {
  /** The stored preferences for a user, or the defaults when the account has never written any. */
  get(userId: number): Promise<UserPreferences>;
  save(userId: number, preferences: UserPreferences): Promise<void>;
  listAll(): Promise<Array<{ userId: number; preferences: UserPreferences }>>;
  deleteAll(): Promise<void>;
}

export interface UsersRepo {
  list(): Promise<User[]>;
  listIncludingDeleted(): Promise<User[]>;
  getById(id: number): Promise<User | null>;
  findByUsername(username: string): Promise<User | null>;
  findByEmail(email: string): Promise<User | null>;
  // Atomic insert that allocates id = MAX(id) + 1 in a single statement so two
  // concurrent admin creates can't compute the same id and silently overwrite
  // each other.
  createNewUser(template: Omit<User, 'id'>): Promise<User>;
  // Throws when the username or email is already taken by another active row,
  // so duplicate-identity races surface instead of silently overwriting state.
  save(user: User, groupIds?: readonly number[]): Promise<void>;
  softDelete(id: number): Promise<boolean>;
}

export interface Passkey {
  id: string;
  userId: number;
  name: string;
  publicKey: string;
  counter: number;
  deviceType: PasskeyDeviceType;
  backedUp: boolean;
  transports: string[];
  aaguid: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export type PasskeyChallengeKind = 'registration' | 'authentication';

export interface PasskeyChallenge {
  id: string;
  kind: PasskeyChallengeKind;
  userId: number | null;
  challenge: string;
  rpId: string;
  origin: string;
  expiresAt: string;
  createdAt: string;
}

export interface PasskeysRepo {
  listAll(): Promise<Passkey[]>;
  listByUserId(userId: number): Promise<Passkey[]>;
  countByUserIds(userIds: readonly number[]): Promise<Map<number, number>>;
  getById(id: string): Promise<Passkey | null>;
  insert(passkey: Passkey): Promise<void>;
  rename(id: string, userId: number, name: string): Promise<Passkey | null>;
  recordUse(id: string, counter: number, backedUp: boolean, lastUsedAt: string): Promise<void>;
  deleteByIdForUser(id: string, userId: number): Promise<boolean>;
  deleteByUserId(userId: number): Promise<number>;
}

export interface PasskeyChallengesRepo {
  create(record: PasskeyChallenge): Promise<void>;
  take(id: string, kind: PasskeyChallengeKind, now: string): Promise<PasskeyChallenge | null>;
  deleteByUserId(userId: number): Promise<number>;
  deleteExpired(now: string): Promise<number>;
}

export interface UsersRestoreInput {
  mode: 'merge' | 'replace';
  users: readonly User[];
  externalIdentities: readonly ExternalIdentity[];
  passkeys: readonly Passkey[];
}

export interface ExternalIdentitiesRepo {
  listAll(): Promise<ExternalIdentity[]>;
  listRemovedUsers(): Promise<RemovedExternalUser[]>;
  find(issuer: string, subject: string): Promise<ExternalIdentity | null>;
  getByUserId(userId: number): Promise<ExternalIdentity | null>;
  updateSnapshot(issuer: string, subject: string, providerUsername: string, idTokenClaims: Record<string, unknown>): Promise<void>;
  // Creates the user, binding, default API key, and default group membership
  // atomically. Any result other than 'created' means nothing was written.
  provisionUser(input: ExternalUserProvision): Promise<ExternalUserProvisionResult>;
  // Forgets the binding of a user who is no longer active, so that the account
  // is provisioned as a new user on its next sign-in. False when that user has
  // no binding or is active: an active one would lose their only way in.
  releaseRemoved(userId: number): Promise<boolean>;
}

export type GroupWithMembers = Group & { memberIds: number[] };

export interface GroupMembership {
  groupId: number;
  userId: number;
  createdAt: string;
}

export interface UserDirectory {
  users: User[];
  groups: Group[];
  memberships: GroupMembership[];
}

export interface GroupsRepo {
  list(): Promise<Group[]>;
  listIncludingDeleted(): Promise<Group[]>;
  getById(id: number): Promise<Group | null>;
  findByName(name: string): Promise<Group | null>;
  create(name: string, hue: number): Promise<Group>;
  save(group: Group): Promise<void>;
  // Restore supplied IDs and memberships atomically, including name swaps.
  restore(groups: readonly GroupWithMembers[]): Promise<void>;
  softDelete(id: number): Promise<boolean>;
  listMemberIds(groupId: number): Promise<number[]>;
  listMemberships(): Promise<Map<number, number[]>>;
  setMember(groupId: number, userId: number, included: boolean): Promise<void>;
  replaceUserGroups(userId: number, groupIds: readonly number[]): Promise<void>;
  listIdsByUserId(userId: number): Promise<number[]>;
  listIdsByUserIds(userIds: readonly number[]): Promise<Map<number, number[]>>;
  replaceMembers(groupId: number, userIds: readonly number[]): Promise<void>;
  deleteMembershipsByUserId(userId: number): Promise<number>;
  deleteAll(): Promise<void>;
}

export interface AccessRecordsRepo {
  list(): Promise<AccessRecord[]>;
  getById(id: number): Promise<AccessRecord | null>;
  listByPrincipal(principal: AccessPrincipal): Promise<AccessRecord[]>;
  listByPrincipals(principals: readonly AccessPrincipal[]): Promise<AccessRecord[]>;
  save(input: AccessRecordInput): Promise<AccessRecord>;
  replace(id: number, input: AccessRecordInput): Promise<AccessRecord | null>;
  reorderModel(upstreamId: string, expectedIds: readonly number[], ids: readonly number[]): Promise<AccessRecord[] | null>;
  delete(id: number): Promise<boolean>;
  deleteByPrincipal(principal: AccessPrincipal): Promise<number>;
  deleteAll(): Promise<void>;
}

export interface SessionsRepo {
  // Null for a session that has ended, too; `deleteExpired` removes those.
  getByIdAndTouch(id: string): Promise<Session | null>;
  create(userId: number, expiresAt: string | null): Promise<Session>;
  deleteExpired(now: string): Promise<number>;
  deleteById(id: string): Promise<boolean>;
  deleteByUserId(userId: number): Promise<number>;
  deleteByUserIdExcept(userId: number, exceptId: string): Promise<number>;
}

export interface UsageRepo {
  // Additive upsert: on (keyId, model, upstream, hour, pricingSelector,
  // metric) conflict, quantities are summed exactly. The first write
  // establishes the unit-price snapshot, including an unpriced snapshot;
  // later writes that share the row keep it unchanged.
  record(record: UsageRecord): Promise<void>;
  query(opts: { keyIds?: readonly string[]; start: string; end: string }): Promise<UsageRecord[]>;
  queryOverview(opts: UsageOverviewQueryOptions): Promise<UsageOverviewResult[]>;
  listAll(): Promise<UsageRecord[]>;
  // Replacement upsert: quantities and unit prices are overwritten from the record.
  set(record: UsageRecord): Promise<void>;
  deleteAll(): Promise<void>;
}

export interface WebSearchUsageRepo {
  record(args: { backend: WebSearchBackendName; keyId: string; action: WebSearchUsageAction; hour: string; requests: number }): Promise<void>;
  query(opts: { backend?: WebSearchBackendName | undefined; keyId?: string | undefined; action?: WebSearchUsageAction; start: string; end: string }): Promise<WebSearchUsageRecord[]>;
  listAll(): Promise<WebSearchUsageRecord[]>;
  set(record: WebSearchUsageRecord): Promise<void>;
  deleteAll(): Promise<void>;
}

export interface PerformanceRepo {
  // Bumps `requests` + one of {ttftSamplesOk, errorsWithOutput} based on
  // `sample.success`, and adds `sample.ttftMs` to `ttftMsSum` plus one TTFT
  // bucket. When `sample.tpotUs` is set, also bumps `tpotSamples`, adds to
  // `tpotUsSum`, and lands one TPOT bucket — a partial-output failure whose
  // stream produced a real TTFT before dying still contributes latency data
  // alongside its error accounting.
  recordSample(sample: PerformanceSample): Promise<void>;
  // Increments `requests` and `errorsNoOutput`; leaves the latency sums,
  // sample counts, and buckets untouched. Used for failures that produced no
  // output tokens (pre-stream / usage-never-arrived errors).
  recordZeroOutputError(dims: PerformanceDimensions): Promise<void>;
  // Increments `requests` and `neutral`; leaves the error counts, latency
  // sums, sample counts, and buckets untouched. Used for successful non-chat
  // calls and chat successes that never got a first output token or a real
  // upstream call.
  recordNeutral(dims: PerformanceDimensions): Promise<void>;
  queryOverview(opts: PerformanceOverviewQueryOptions): Promise<PerformanceOverviewResult>;
  querySlices(opts: PerformanceSliceQuery): Promise<PerformanceQuerySlice[]>;
  listAll(): Promise<PerformanceMetricsRecord[]>;
  // Replacement upsert used by admin restore paths.
  set(record: PerformanceMetricsRecord): Promise<void>;
  deleteAll(): Promise<void>;
}

export interface SiteSettings {
  // null = this deployment has not chosen a name; the dashboard renders its
  // built-in default and keeps tracking it across releases.
  siteName: string | null;
  // null = deployment has not configured its authoritative external origin;
  // OIDC single sign-on and WebAuthn passkeys both require it.
  publicOrigin: string | null;
  // null = follow runtime default (`defaultOffloadLargeRequestFields`).
  offloadLargeRequestFields: boolean | null;
}

export interface SiteSettingsRepo {
  get(): Promise<SiteSettings>;
  save(settings: SiteSettings): Promise<void>;
}

// Sign-in through an OpenID Connect provider. Configuration fields are validated
// as complete only when `enabled` is true; disabled settings may hold blank or
// incomplete drafts.
export interface SingleSignOnSettings {
  enabled: boolean;
  providerName: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  defaultGroupIds: number[];
  sessionTtlHours: number;
}

export interface SingleSignOnRepo {
  get(): Promise<SingleSignOnSettings>;
  save(settings: SingleSignOnSettings): Promise<void>;
}

export interface ClientSettingsRecord {
  scope: ClientSettingsOverrideScope;
  scopeId: string;
  settings: ClientSettingsOverrides;
}

export interface ClientSettingsRepo {
  get(scope: ClientSettingsOverrideScope, scopeId: string): Promise<ClientSettingsOverrides>;
  getEffectiveLayers(userId: number, apiKeyId: string): Promise<{
    global: ClientSettingsOverrides;
    user: ClientSettingsOverrides;
    key: ClientSettingsOverrides;
  }>;
  listByScope(scope: ClientSettingsOverrideScope, scopeIds: readonly string[]): Promise<Map<string, ClientSettingsOverrides>>;
  save(scope: ClientSettingsOverrideScope, scopeId: string, settings: ClientSettingsOverrides): Promise<void>;
  listAll(): Promise<ClientSettingsRecord[]>;
  deleteAll(): Promise<void>;
}

export interface WebSearchConfigRepo {
  get(): Promise<unknown>;
  save(config: WebSearchConfig): Promise<void>;
}

export type UpstreamModelSource = 'manual' | 'auto';

export interface UpstreamModelEntry {
  readonly source: UpstreamModelSource;
  readonly model: UpstreamModel;
}

export type UpstreamModelsCacheAction =
  | { readonly kind: 'preserve' }
  | { readonly kind: 'mark-stale' }
  | { readonly kind: 'clear-cache' }
  | { readonly kind: 'set-fresh'; readonly revision: number; readonly fetchedAt: number };

export interface UpstreamModelsWritePayload {
  // Replace upstream_models rows for this upstream atomically with the upstream write.
  readonly models?: readonly UpstreamModelEntry[];
  readonly cacheAction: UpstreamModelsCacheAction;
}

export interface EnabledUpstreamModelsCacheRow {
  readonly id: string;
  readonly version: number;
  readonly kind: UpstreamKind;
  readonly config: unknown;
  readonly modelsCache: UpstreamModelsCacheState;
}

export interface UpstreamInsertInput {
  readonly upstream: UpstreamRecord;
  readonly manualModels?: readonly UpstreamModelConfig[];
  readonly modelsWrite?: UpstreamModelsWritePayload;
}

export interface UpstreamRepo {
  list(): Promise<StoredUpstreamRecord[]>;
  listIds(): Promise<string[]>;
  listMeta(): Promise<StoredUpstreamMeta[]>;
  getMetaByIds(ids: readonly string[]): Promise<StoredUpstreamMeta[]>;
  getById(id: string): Promise<StoredUpstreamRecord | null>;
  listEnabledModelsCacheRows(): Promise<EnabledUpstreamModelsCacheRow[]>;
  reorder(
    expectedIds: readonly string[],
    assignments: readonly { id: string; sortOrder: number }[],
  ): Promise<StoredUpstreamMeta[] | null>;
  insertAtEnd(input: UpstreamInsertInput): Promise<StoredUpstreamRecord | null>;
  insert(input: UpstreamInsertInput): Promise<StoredUpstreamRecord | null>;
  replace(input: {
    readonly previous: StoredUpstreamRecord;
    readonly upstream: UpstreamRecord;
    readonly replaceState?: boolean;
    readonly manualModels?: readonly UpstreamModelConfig[];
    readonly modelsWrite?: UpstreamModelsWritePayload;
  }): Promise<StoredUpstreamRecord | null>;
  delete(id: string): Promise<boolean>;
  deleteAll(): Promise<void>;
  // Upstream state write with optimistic concurrency, used both by the
  // gateway's own token-rotation work and by the operator-triggered OAuth
  // refresh / probe routes. The repo reads, applies `mutate`, and writes under
  // a CAS, retrying against the winner when it loses; exhausting the retries
  // throws. See UpstreamStateRepo in @floway-dev/upstream for why the change
  // is a function.
  saveState(id: string, mutate: (current: unknown, version: number) => unknown): Promise<void>;
  publishModelsRefresh(input: ModelsRefreshSuccessInput): Promise<number | null>;
  recordModelsRefreshFailure(input: ModelsRefreshFailureInput): Promise<boolean>;
}

export interface ModelsRefreshSuccessInput {
  readonly id: string;
  readonly version: number;
  readonly revision: number;
  readonly fetchedAt: number;
  readonly models: readonly UpstreamModelEntry[];
}

export interface ModelsRefreshFailureInput {
  readonly id: string;
  readonly version: number;
  readonly error: { readonly message: string; readonly at: number };
}

export interface ResolvedUpstreamModelMatch {
  readonly matchedInputId: string;
  readonly matchedForm: 'unprefixed' | 'prefixed';
  readonly upstream: StoredUpstreamRecord;
  readonly model: UpstreamModel;
}

export interface CatalogUpstreamRow {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly name: string;
  readonly hue: number;
  readonly modelPrefix: ModelPrefixConfig | null;
}

export interface UpstreamCatalogFilter {
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly preserveIncludeOrder?: boolean;
}

export interface UpstreamModelsRepo {
  resolve(input: {
    readonly modelIds: readonly string[];
    readonly upstreamIds: readonly string[] | null;
  }): Promise<ResolvedUpstreamModelMatch[]>;
  listCatalog(filter: UpstreamCatalogFilter | null): Promise<{
    readonly upstreams: CatalogUpstreamRow[];
    readonly modelsByUpstream: Map<string, UpstreamModel[]>;
  }>;
  listAddressableIdsForUpstreams(upstreamIds: readonly string[]): Promise<{
    readonly upstreamId: string;
    readonly modelId: string;
    readonly addressableId: string;
  }[]>;
  countActiveByUpstream(upstreamIds?: readonly string[]): Promise<Map<string, number | null>>;
  listByUpstream(upstreamId: string, options?: { readonly source?: UpstreamModelSource }): Promise<UpstreamModelEntry[]>;
  getByKey(upstreamId: string, modelId: string, kind: ModelKind): Promise<UpstreamModel | null>;
  listManualModels(upstreamId: string): Promise<UpstreamModelConfig[]>;
  listManualModelsByUpstreams(upstreamIds: readonly string[]): Promise<Map<string, UpstreamModelConfig[]>>;
}

export interface ProxyRecord {
  id: string;
  name: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  // Operator-set per-proxy override of the dial-stage deadline (seconds).
  // null falls back to the gateway-wide dial-stage default.
  dialTimeoutSeconds: number | null;
}

export interface ProxyRepo {
  list(): Promise<ProxyRecord[]>;
  getById(id: string): Promise<ProxyRecord | null>;
  insert(input: { id: string; name: string; url: string; dialTimeoutSeconds: number | null }): Promise<ProxyRecord>;
  // Returns the updated record alongside the bit `url` actually changed by
  // this patch so callers that react to URL edits (e.g. wiping outstanding
  // backoff rows) don't need a redundant getById round-trip.
  patch(id: string, patch: { name?: string; url?: string; dialTimeoutSeconds?: number | null }): Promise<{ record: ProxyRecord; urlChanged: boolean } | null>;
  // Upsert: an id collision overwrites the configurable columns (name, url,
  // dial_timeout_seconds) and refreshes updated_at; created_at belongs to the
  // local deployment and is preserved.
  save(record: { id: string; name: string; url: string; dialTimeoutSeconds: number | null }): Promise<void>;
  delete(id: string): Promise<boolean>;
  deleteAll(): Promise<void>;
  findUpstreamsReferencing(proxyId: string): Promise<string[]>;
}

export interface BackoffRow {
  proxyId: string;
  upstreamId: string;
  failCount: number;
  // Unix seconds.
  expiresAt: number;
  lastError: string | null;
  lastErrorAt: number | null;
}

export interface ProxyDialBackoffPolicy {
  readonly initialDelaySeconds: number;
  readonly maxDelaySeconds: number;
}

export interface ProxyBackoffRepo {
  recordDialFailure(
    proxyId: string,
    upstreamId: string,
    errorMessage: string,
    policy: ProxyDialBackoffPolicy,
  ): Promise<void>;
  recordDialSuccess(proxyId: string, upstreamId: string): Promise<void>;
  listForUpstream(upstreamId: string): Promise<BackoffRow[]>;
  listForProxy(proxyId: string): Promise<BackoffRow[]>;
  listAll(): Promise<BackoffRow[]>;
  resetForProxy(proxyId: string): Promise<void>;
  reset(proxyId: string, upstreamId: string): Promise<void>;
}

// One alias row. The wire DTO (`ModelAlias` in @floway-dev/gateway-contracts)
// is the snake_case projection of this record; conversion lives in
// gateway/control-plane/src/model-aliases/serialize.ts.
export interface ModelAliasRecord {
  // Server-issued row handle. Stable across renames, so it is what the
  // control-plane routes address; `name` is operator-owned public data.
  id: string;
  name: string;
  kind: ModelKind;
  selection: AliasSelection;
  // null = derive at render time from targets + rules.
  displayName: string | null;
  // Listing-only visibility: filtered by `synthesizeListedAliases` before
  // an alias enters /v1/models. Dispatch stays alias-agnostic on this flag,
  // so a hidden alias remains resolvable at request time.
  visibleInModelsList: boolean;
  // Order is meaningful for selection=first-available; preserved (but
  // ignored) for selection=random.
  targets: AliasTarget[];
  // null = compute the announced /v1/models payload automatically from
  // targets + rules at listing time. A non-null payload replaces the
  // computed value at the top-level sub-block boundary (`limits` /
  // `chat`); omitted sub-blocks fall back to the computation but a
  // present sub-block wins wholesale (it does not merge per-leaf).
  announcedMetadata: AnnouncedMetadata | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface ModelAliasesRepo {
  list(): Promise<ModelAliasRecord[]>;
  getById(id: string): Promise<ModelAliasRecord | null>;
  getByName(name: string): Promise<ModelAliasRecord | null>;
  // Throws on name collision. The thrown Error's message contains
  // `UNIQUE constraint failed: model_aliases.name` — SQLite's own
  // constraint-violation string — so the route layer can match on the
  // message and surface a 409 without knowing which repo backend fired.
  insert(record: ModelAliasRecord): Promise<void>;
  // Overwrites the row keyed by `record.id`, renames included: `name` is a
  // plain column now, so a rename is one UPDATE. Throws when the id does not
  // exist, or when the new name collides with a different row (same
  // `UNIQUE constraint failed: model_aliases.name` message as `insert`).
  update(record: ModelAliasRecord): Promise<void>;
  delete(id: string): Promise<boolean>;
  deleteAll(): Promise<void>;
}

export interface StoredOpenAIResponsesItem {
  id: string;
  apiKeyId: string;
  payload: StoredOpenAIResponsesItemPayload;
  itemHash: string;
  refreshedAt: number;
}

export interface StoredOpenAIResponsesItemPayload {
  item: unknown;
}

export interface OpenAIResponsesItemsRepo {
  lookupMany(apiKeyId: string, ids: readonly string[], earliestVisibleCutoff: number): Promise<StoredOpenAIResponsesItem[]>;
  lookupManyByItemHash(apiKeyId: string, hashes: readonly string[], earliestVisibleCutoff: number): Promise<StoredOpenAIResponsesItem[]>;
  insertMany(
    items: readonly StoredOpenAIResponsesItem[],
    earliestVisibleCutoff: number,
    sourceFileStore?: FileStore,
  ): Promise<void>;
  refreshMany(
    items: readonly StoredOpenAIResponsesItem[],
    refreshedAt: number,
    earliestVisibleCutoff: number,
  ): Promise<void>;
  deleteExpiredBatch(apiKeyId: string, now: number, limit: number): Promise<number>;
  findOldestRefreshedAt(apiKeyId: string): Promise<number | null>;
  deleteAll(): Promise<void>;
}

export interface StoredOpenAIResponsesSnapshot {
  id: string;
  apiKeyId: string;
  itemIds: string[];
  refreshedAt: number;
}

export interface OpenAIResponsesSnapshotsRepo {
  lookup(apiKeyId: string, id: string, earliestVisibleCutoff: number): Promise<StoredOpenAIResponsesSnapshot | null>;
  insert(snapshot: StoredOpenAIResponsesSnapshot): Promise<void>;
  deleteExpiredBatch(apiKeyId: string, now: number, limit: number): Promise<number>;
  findOldestRefreshedAt(apiKeyId: string): Promise<number | null>;
  deleteAll(): Promise<void>;
}

export interface StoredUpstreamResponsesState {
  readonly upstreamId: string;
  readonly apiKeyId: string;
  readonly prefixHash: string;
  readonly responseId: string;
  readonly parentPrefixHash: string | null;
  readonly expiresAt: number;
}

export interface UpstreamResponsesStateMatch {
  readonly prefixHash: string;
  readonly responseId: string;
  readonly expiresAt: number;
}

// Data-plane backend contract for upstream stateful OpenAI Responses prefix
// tracking. Kept free of SQL/lifecycle methods so non-SQL backends (such as
// ephemeral WebSocket/Durable Object state) can implement the same contract.
export interface UpstreamResponsesStateBackend {
  lookupLongestPrefix(
    upstreamId: string,
    apiKeyId: string,
    candidateHashesDesc: readonly string[],
    nowMs: number,
  ): Promise<UpstreamResponsesStateMatch | null>;
  upsert(record: StoredUpstreamResponsesState): Promise<void>;
  deleteAncestors(upstreamId: string, apiKeyId: string, prefixHash: string): Promise<number>;
}

export interface UpstreamResponsesStateRepo extends UpstreamResponsesStateBackend {
  deleteExpiredBatch(nowMs: number, limit: number): Promise<number>;
}

export interface SpilledFilesRepo {
  stageInboundPack(
    fileKey: string,
    apiKeyId: string,
    requestId: string,
    collectAfter: number,
  ): Promise<void>;
  claimStagedInboundPack(token: string, fileKey: string, now: number): Promise<boolean>;
  claimCollectible(token: string, now: number, staleClaimedBefore: number, limit: number): Promise<string[]>;
  acknowledge(token: string): Promise<number>;
}

export type ExpirationDomain = 'responses' | 'dumps';

export interface ExpirationSweepClaim {
  domain: ExpirationDomain;
  keyId: string;
  revision: number;
}

export type ExpirationSweepCompletion =
  | { kind: 'drained'; nextDueAt: number | null }
  | { kind: 'partial'; retryAt: number };

export interface ExpirationSweepsRepo {
  backfillCleanupTracking(limit: number): Promise<void>;
  schedule(domain: ExpirationDomain, keyId: string, dueAt: number): Promise<void>;
  claim(token: string, now: number, staleClaimedBefore: number): Promise<ExpirationSweepClaim | null>;
  complete(token: string, expectedRevision: number, completion: ExpirationSweepCompletion): Promise<void>;
}

export interface ScheduledMaintenanceRepo {
  tryClaim(token: string, now: number, staleClaimedBefore: number): Promise<boolean>;
  renew(token: string, now: number): Promise<void>;
  release(token: string): Promise<void>;
}

export interface UpstreamMetricsRepo {
  listAll(): Promise<UpstreamMetricRecord[]>;
  set(record: UpstreamMetricRecord): Promise<void>;
  deleteAll(): Promise<void>;
  record(record: UpstreamMetricRecord): Promise<void>;
  // The latest sample of each series in every `step`-wide bucket counted from
  // `start`, which is Prometheus's range-query semantics for gauges.
  query(upstreamId: string, start: number, end: number, step: number): Promise<UpstreamMetricRecord[]>;
}

export type StoredPluginServerStatus = 'active' | 'incompatible' | 'failed' | 'not-provided';

export interface StoredPluginEvaluation {
  readonly archiveIncompatible: boolean;
  readonly archiveDiagnosticsJson: string | null;
  readonly serverStatus: StoredPluginServerStatus | null;
  readonly serverDiagnosticsJson: string | null;
  readonly serverCompatFingerprint: string | null;
}

export interface StoredPluginRecord extends StoredPluginEvaluation {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly archiveKey: string;
  readonly manifestJson: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PluginsRepo {
  list(): Promise<StoredPluginRecord[]>;
  getById(id: string): Promise<StoredPluginRecord | null>;
  insert(record: StoredPluginRecord): Promise<boolean>;
  update(record: StoredPluginRecord): Promise<boolean>;
  updateEvaluation(id: string, sha256: string, evaluation: StoredPluginEvaluation): Promise<boolean>;
  setEnabled(id: string, enabled: boolean, updatedAt: string): Promise<boolean>;
  deleteById(id: string): Promise<boolean>;
}

export interface StoredPluginKvEntry {
  readonly key: string;
  readonly valueJson: string;
  readonly version: number;
  readonly expiresAt: number | null;
  readonly updatedAt: number;
}

export interface StoredPluginFileEntry {
  readonly key: string;
  readonly storageKey: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly expiresAt: number | null;
  readonly updatedAt: number;
}

export interface PluginFileDeleteResult {
  readonly deleted: boolean;
  readonly storageKey: string | null;
}

export interface PluginKvIncrementTtl {
  readonly expiresAt: number;
  readonly mode: PluginKvIncrementTtlMode;
}

export interface PluginStorageListQuery extends PluginStorageListOptions {
  readonly limit: number;
}

export interface PluginStorageRepo {
  kvGet(pluginId: string, key: string, nowMs: number): Promise<StoredPluginKvEntry | null>;
  kvSet(
    pluginId: string,
    key: string,
    valueJson: string,
    expiresAt: number | null,
    nowMs: number,
  ): Promise<number>;
  kvSetIfAbsent(
    pluginId: string,
    key: string,
    valueJson: string,
    expiresAt: number | null,
    nowMs: number,
  ): Promise<PluginKvConditionalWriteResult>;
  kvCompareAndSet(
    pluginId: string,
    key: string,
    expectedVersion: number,
    valueJson: string,
    expiresAt: number | null | undefined,
    nowMs: number,
  ): Promise<PluginKvConditionalWriteResult>;
  kvIncrement(
    pluginId: string,
    key: string,
    delta: number,
    ttl: PluginKvIncrementTtl | null,
    nowMs: number,
  ): Promise<number>;
  kvDelete(pluginId: string, key: string, nowMs: number): Promise<boolean>;
  kvList(
    pluginId: string,
    options: PluginStorageListQuery,
    nowMs: number,
  ): Promise<PluginStorageListPage<StoredPluginKvEntry>>;
  kvDeleteExpired(nowMs: number, limit: number): Promise<number>;
  fileGet(pluginId: string, key: string, nowMs: number): Promise<StoredPluginFileEntry | null>;
  filePut(pluginId: string, entry: StoredPluginFileEntry): Promise<void>;
  fileDelete(pluginId: string, key: string, nowMs: number): Promise<PluginFileDeleteResult>;
  fileList(
    pluginId: string,
    options: PluginStorageListQuery,
    nowMs: number,
  ): Promise<PluginStorageListPage<StoredPluginFileEntry>>;
  fileDeleteExpired(nowMs: number, limit: number): Promise<string[]>;
  deleteAllForPlugin(pluginId: string): Promise<string[]>;
}

export interface StoredPluginScheduledJob {
  readonly pluginId: string;
  readonly jobId: string;
  readonly lastRunAt: number | null;
  readonly lockedUntil: number | null;
  readonly lastError: string | null;
}

export interface PluginScheduledJobsRepo {
  tryClaim(
    pluginId: string,
    jobId: string,
    lockToken: string,
    nowMs: number,
    lockUntilMs: number,
    intervalMs: number,
  ): Promise<boolean>;
  markFinished(
    pluginId: string,
    jobId: string,
    lockToken: string,
    finishedAtMs: number,
    lastError: string | null,
  ): Promise<void>;
  listAll(): Promise<StoredPluginScheduledJob[]>;
  deleteStaleJobs(pluginId: string, activeJobIds: readonly string[]): Promise<void>;
  deleteAllForPlugin(pluginId: string): Promise<void>;
}

export interface Repo {
  // Active users, groups and their memberships must share one read snapshot.
  readUserDirectory(): Promise<UserDirectory>;
  // Writes imported users and their external identities as one atomic unit.
  // User ids are reallocated from MAX(id), so a binding that outlived its user
  // row, or a sign-in landing between the two writes, would hand one person's
  // account to another. `replace` also clears existing users, bindings, and
  // sessions inside the same unit.
  restoreUsers(input: UsersRestoreInput): Promise<void>;
  upstreamMetrics: UpstreamMetricsRepo;
  apiKeys: ApiKeyRepo;
  users: UsersRepo;
  externalIdentities: ExternalIdentitiesRepo;
  passkeys: PasskeysRepo;
  passkeyChallenges: PasskeyChallengesRepo;
  userPreferences: UserPreferencesRepo;
  groups: GroupsRepo;
  accessRecords: AccessRecordsRepo;
  sessions: SessionsRepo;
  usage: UsageRepo;
  webSearchUsage: WebSearchUsageRepo;
  performance: PerformanceRepo;
  siteSettings: SiteSettingsRepo;
  singleSignOn: SingleSignOnRepo;
  clientSettings: ClientSettingsRepo;
  webSearchConfig: WebSearchConfigRepo;
  upstreams: UpstreamRepo;
  upstreamModels: UpstreamModelsRepo;
  proxies: ProxyRepo;
  proxyBackoffs: ProxyBackoffRepo;
  modelAliases: ModelAliasesRepo;
  openaiResponsesItems: OpenAIResponsesItemsRepo;
  openaiResponsesSnapshots: OpenAIResponsesSnapshotsRepo;
  upstreamResponsesState: UpstreamResponsesStateRepo;
  spilledFiles: SpilledFilesRepo;
  expirationSweeps: ExpirationSweepsRepo;
  scheduledMaintenance: ScheduledMaintenanceRepo;
  agentSetup: AgentSetupRepository;
  plugins: PluginsRepo;
  pluginScheduledJobs: PluginScheduledJobsRepo;
  pluginStorage: PluginStorageRepo;
}
