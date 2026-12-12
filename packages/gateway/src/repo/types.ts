import type { OverviewBucket, OverviewBucketId } from './telemetry-bucket-sql.ts';
import type { AccessPrincipal, AccessRecord, AccessRecordInput } from '../access-control/types.ts';
import type { PerformanceTelemetryContext } from '../data-plane/shared/telemetry/types.ts';
import type { WebSearchConfig, WebSearchBackendName } from '../shared/web-search-backends.ts';
import type { AgentSetupRepository } from '@floway-dev/agent-setup';
import type { AliasSelection, AliasTarget, AnnouncedMetadata, BillingMetric, DecimalString, ModelKind, ModelPrefixConfig, PricingSelector, UserPreferences } from '@floway-dev/protocols/common';
import type { UpstreamModel, UpstreamMetricIdentity, UpstreamModelConfig, UpstreamKind, UpstreamRecord } from '@floway-dev/upstream';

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
  // Shuffle the effective upstream order once per model resolution.
  randomizeUpstreams: boolean;
  deletedAt: string | null;
  // null = dump capture disabled; positive integer = seconds of retention.
  dumpRetentionSeconds: number | null;
  // 0 = durable Stateful OpenAI Responses disabled; a positive value is seconds in
  // whole-day increments. Reuse lifetime is quantized to UTC days.
  openaiResponsesRetentionSeconds: number;
}

export interface User {
  id: number;
  username: string;
  // null = the row is not a credential — sign-in is only possible via
  // the blank-username /auth/login path (ADMIN_KEY match, or the
  // dev-only passwordless shortcut when ADMIN_KEY is unset).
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
}

export interface UsageRecord {
  keyId: string;
  model: string;
  upstream: string | null;
  hour: string;
  // Canonical, self-describing selector coordinate for this bucket. The SQL
  // identity stores its sorted-key JSON form; repository reads expose the typed
  // object. `{}` is the base coordinate.
  pricingSelector: PricingSelector;
  requests: number;
  metrics: UsageMetricRecord[];
}

export type UsageOverviewGroupBy = 'keyId' | 'userId' | 'model' | 'upstream';
export type UsageOverviewAxis = UsageOverviewGroupBy | 'none';

export interface UsageOverviewRecord {
  group: string;
  requests: number;
  metrics: Array<{ metric: BillingMetric; quantity: DecimalString }>;
  cost: DecimalString | null;
}

export interface UsageOverviewFilters {
  keyIds: readonly string[];
  userIds: readonly number[];
  models: readonly string[];
  upstreams: readonly string[];
}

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

export interface UsageOverviewResult {
  firstHour: string;
  lastHour: string;
  axes: Record<UsageOverviewAxis, UsageOverviewRecord[]>;
  dimensionValues: {
    keyIds: string[];
    userIds: number[];
    models: string[];
    upstreams: string[];
  };
}

export interface UsageMetricRecord {
  metric: BillingMetric;
  quantity: DecimalString;
  unitPrice: DecimalString | null;
}

export type UsageQuantities = Partial<Record<BillingMetric, DecimalString>>;

// Disjoint protocol-level token counts. Absent keys mean zero for that
// token category. No key's count overlaps another's. `tier` is only the normalized
// upstream observation used in `PricingContext`; it is projected into the
// generic `pricingSelector` at recording time and is not persisted directly.
export interface TokenUsage {
  input?: number;
  input_cache_read?: number;
  input_cache_write?: number;
  input_cache_write_1h?: number;
  input_image?: number;
  output?: number;
  output_image?: number;
  tier?: string | null;
}

export type WebSearchUsageAction = 'search' | 'fetch_page';

export interface WebSearchUsageRecord {
  backend: WebSearchBackendName;
  keyId: string;
  action: WebSearchUsageAction;
  hour: string;
  requests: number;
}

// `ttft_ms` is time to first token in milliseconds; `tpot_us` is time per
// output token in microseconds.
export type PerformanceMetric = 'ttft_ms' | 'tpot_us';

// A performance-summary row is a `PerformanceTelemetryContext` (the gateway
// metering identity the recorder threads through the request) plus the
// aggregation bucket. Keeping the shape a strict extension guarantees a
// context can be spread into a dimensions object without repeating field
// names or drifting them out of sync.
export interface PerformanceDimensions extends PerformanceTelemetryContext {
  hour: string;              // 'YYYY-MM-DDTHH'
}

// TPOT is measurable only when at least two output tokens are reported; the
// caller (recordPerformance) enforces that gate before setting `tpotUs`. A
// TTFT-only sample omits it entirely.
//
// `success` discriminates a healthy TTFT sample from a partial-output failure
// — the stream produced enough to yield a real TTFT (and possibly TPOT)
// sample before failing. The repo routes the row to `ttft_samples_ok` when
// success is true, or `errors_with_output` when false, so the counter
// partition stays disjoint by construction.
export interface PerformanceSample extends PerformanceDimensions {
  ttftMs: number;
  tpotUs?: number;
  success: boolean;
}

export interface PerformanceBucketRow {
  metric: PerformanceMetric;
  lower: number;
  upper: number | null;
  count: number;
}

// Partition-first counters — exactly one of the four counters bumps per
// request, and their sum equals `requests`. `tpotSamples` is orthogonal (a
// subset of `ttftSamplesOk + errorsWithOutput` where the stream produced
// at least two output tokens). Display-friendly totals derive at
// aggregation time:
//   ttftSamples = ttftSamplesOk + errorsWithOutput
//   errors      = errorsWithOutput + errorsNoOutput
export interface PerformanceTelemetryRecord extends PerformanceDimensions {
  requests: number;
  ttftSamplesOk: number;      // successful streams with a TTFT stamp
  errorsWithOutput: number;   // failures that streamed at least one token (carry a TTFT sample)
  errorsNoOutput: number;     // pre-stream / usage-never-arrived failures
  neutral: number;            // successes with no TTFT (non-chat / no upstream call / no first-token frame)
  tpotSamples: number;        // subset of TTFT-carrying rows with a measurable inter-token interval
  ttftMsSum: number;
  tpotUsSum: number;
  buckets: readonly PerformanceBucketRow[];
}

export type PerformanceGroupBy = 'none' | 'keyId' | 'userId' | 'model' | 'upstream' | 'operation' | 'runtimeLocation';
export type PerformanceOverviewGroupBy = Exclude<PerformanceGroupBy, 'none'>;
export type PerformanceOverviewAxis = PerformanceGroupBy | 'series';

export interface PerformanceDisplayRecord {
  bucket: string;
  group: string;
  requests: number;
  errors: number;
  ttftSamples: number;
  tpotSamples: number;
  neutral: number;
  ttftMsP50: number | null;
  ttftMsP95: number | null;
  ttftMsP99: number | null;
  tpotUsP50: number | null;
  tpotUsP95: number | null;
  tpotUsP99: number | null;
}

export interface PerformanceOverviewFilters {
  keyIds: readonly string[];
  userIds: readonly number[];
  models: readonly string[];
  upstreams: readonly string[];
  operations: readonly string[];
  runtimeLocations: readonly string[];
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

export interface PerformanceOverviewResult {
  series: PerformanceDisplayRecord[];
  axes: Record<PerformanceGroupBy, PerformanceDisplayRecord[]>;
  dimensionValues: {
    models: string[];
    upstreams: string[];
    operations: string[];
    runtimeLocations: string[];
    userIds: number[];
    keyIds: string[];
  };
}

export interface PerformanceSliceQuery extends Omit<PerformanceOverviewQueryOptions, 'groupBy' | 'bucketForHour'> {
  dimension: PerformanceGroupBy;
  ownedKeysOnly: boolean;
  bucket: OverviewBucket;
  hourlyBuckets: readonly OverviewBucketId[];
  includeTotals: boolean;
  includeFacets: boolean;
}

export interface PerformanceSliceRecord extends Pick<PerformanceDisplayRecord, 'group' | 'requests' | 'errors' | 'ttftSamples' | 'tpotSamples' | 'neutral'> {
  buckets: PerformanceBucketRow[];
}

export interface PerformanceQuerySlice {
  firstHour: string;
  lastHour: string;
  rows: PerformanceSliceRecord[];
  total?: PerformanceSliceRecord;
  dimensionValues: PerformanceOverviewResult['dimensionValues'];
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
  'name' | 'key' | 'upstreamIds' | 'randomizeUpstreams' | 'dumpRetentionSeconds' | 'openaiResponsesRetentionSeconds'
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
  // Atomic insert that allocates id = MAX(id) + 1 in a single statement so two
  // concurrent admin creates can't compute the same id and silently overwrite
  // each other.
  createNewUser(template: Omit<User, 'id'>): Promise<User>;
  // Throws when the username is already taken by another active row, so
  // duplicate-username races surface instead of silently overwriting state.
  save(user: User, groupIds?: readonly number[]): Promise<void>;
  softDelete(id: number): Promise<boolean>;
  deleteAll(): Promise<void>;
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
  getByIdAndTouch(id: string): Promise<Session | null>;
  create(userId: number): Promise<Session>;
  deleteById(id: string): Promise<boolean>;
  deleteByUserId(userId: number): Promise<number>;
  deleteByUserIdExcept(userId: number, exceptId: string): Promise<number>;
  deleteAll(): Promise<void>;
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
  listAll(): Promise<PerformanceTelemetryRecord[]>;
  // Replacement upsert used by admin restore paths.
  set(record: PerformanceTelemetryRecord): Promise<void>;
  deleteAll(): Promise<void>;
}

export interface SiteSettings {
  // null = this deployment has not chosen a name; the dashboard renders its
  // built-in default and keeps tracking it across releases.
  siteName: string | null;
}

export interface SiteSettingsRepo {
  get(): Promise<SiteSettings>;
  save(settings: SiteSettings): Promise<void>;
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

export interface DueModelsRefreshCandidate {
  readonly id: string;
  readonly version: number;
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
  listDueModelsRefresh(revision: number, nowMs: number): Promise<DueModelsRefreshCandidate[]>;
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
  // throws. See UpstreamsRepoSlim in @floway-dev/upstream for why the change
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

export interface ProxyBackoffRepo {
  recordDialFailure(proxyId: string, upstreamId: string, errorMessage: string): Promise<void>;
  recordDialSuccess(proxyId: string, upstreamId: string): Promise<void>;
  listForUpstream(upstreamId: string): Promise<BackoffRow[]>;
  listForProxy(proxyId: string): Promise<BackoffRow[]>;
  listAll(): Promise<BackoffRow[]>;
  resetForProxy(proxyId: string): Promise<void>;
  reset(proxyId: string, upstreamId: string): Promise<void>;
}

// One alias row. The wire DTO (`ModelAlias` in @floway-dev/protocols/common)
// is the snake_case projection of this record; conversion lives in
// control-plane/model-aliases/serialize.ts.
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
  insertMany(items: readonly StoredOpenAIResponsesItem[], earliestVisibleCutoff: number): Promise<void>;
  refreshMany(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number, earliestVisibleCutoff: number): Promise<void>;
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
  deleteByUpstream(upstreamId: string): Promise<number>;
  deleteExpiredBatch(nowMs: number, limit: number): Promise<number>;
  deleteAll(): Promise<void>;
}

export interface SpilledFilesRepo {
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

// The Agent Setup lease store. Its shape, record, and mutation discriminants
// are owned by @floway-dev/agent-setup; the SQL and in-memory implementations
// here satisfy that contract. Re-exported so the repo layer imports one source.
export type { AgentSetupMutation, AgentSetupRecord, AgentSetupRenewal, AgentSetupRepository } from '@floway-dev/agent-setup';

export interface UpstreamMetricRecord extends UpstreamMetricIdentity {
  upstreamId: string;
  timestamp: number;
  value: number;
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

export interface Repo {
  // Active users, groups and their memberships must share one read snapshot.
  readUserDirectory(): Promise<UserDirectory>;
  upstreamMetrics: UpstreamMetricsRepo;
  apiKeys: ApiKeyRepo;
  users: UsersRepo;
  userPreferences: UserPreferencesRepo;
  groups: GroupsRepo;
  accessRecords: AccessRecordsRepo;
  sessions: SessionsRepo;
  usage: UsageRepo;
  webSearchUsage: WebSearchUsageRepo;
  performance: PerformanceRepo;
  siteSettings: SiteSettingsRepo;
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
}
