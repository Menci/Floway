import { z } from 'zod';

import { emailSchema, passkeyNameSchema, publicOriginSchema, singleSignOnSettingsSchema, USERNAME_PATTERN } from '../schemas.ts';
import { PASSWORD_HASH_SCHEME } from '../shared/passwords.ts';
import { parseUpstreamIdsValue } from '../shared/upstream-ids.ts';
import { accessRecordInputSchema } from '@floway-dev/gateway-access-control';
import type { AccessRecordInput } from '@floway-dev/gateway-access-control';
import {
  assertWebSearchBackendName,
  CLIENT_SETTINGS_OVERRIDE_SCOPES,
  parseClientSettingsOverrides,
  parsePerformanceOperation,
  parseUserPreferences,
  PASSKEY_DEVICE_TYPES,
  RETENTION_MAX_SECONDS,
  type PerformanceMetricsRecord,
  type SerializedProxyRecord,
  type UpstreamMetricRecord,
  type UsageRecord,
  type UserPreferences,
  type WebSearchUsageRecord,
  usageMetricRows,
} from '@floway-dev/gateway-contracts';
import type { WithPluginLease } from '@floway-dev/gateway-plugins-shared';
import type { ApiKey, ClientSettingsRecord, ExternalIdentity, Group, Passkey, SingleSignOnSettings, SiteSettings, User } from '@floway-dev/gateway-repo';
import { parseServerSecret, SEED_ADMIN_USER_ID } from '@floway-dev/gateway-repo';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import { parseWebSearchConfigStrict } from '@floway-dev/gateway-web-search';
import { isJsonObject } from '@floway-dev/json-shared';
import {
  BILLING_METRICS,
  canonicalizePricingSelector,
  type PricingSelector,
} from '@floway-dev/pricing';
import { parseProxyUri } from '@floway-dev/proxy-shared';
import {
  isDirectFallbackId,
  normalizeProxyFallbackList,
  normalizeUpstreamHue,
  normalizeUpstreamMetricIdentity,
  parseDisabledPublicModelIdsWire,
  parseOptionOverridesWire,
  type UpstreamModelConfig,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import type { UpstreamControlPlaneRegistry } from '@floway-dev/upstream-control-plane';
import { isValidUpstreamKind, modelsField, normalizeModelPrefix } from '@floway-dev/upstream-shared';

export type SerializedProxy = Pick<SerializedProxyRecord, 'id' | 'name' | 'url' | 'dial_timeout_seconds'>;

export interface ImportedUpstream {
  readonly record: UpstreamRecord;
  readonly manualModels?: UpstreamModelConfig[];
}

export interface ParsedImportData {
  users: User[];
  externalIdentities: ExternalIdentity[];
  passkeys: Passkey[];
  userPreferences: Array<{ userId: number; preferences: UserPreferences }>;
  groups: Array<Group & { memberIds: number[] }>;
  accessRecords: AccessRecordInput[];
  apiKeys: ApiKey[];
  upstreams: ImportedUpstream[];
  proxies: SerializedProxy[];
  usage: UsageRecord[];
  searchUsage: WebSearchUsageRecord[];
  upstreamMetrics: UpstreamMetricRecord[];
  performance: PerformanceMetricsRecord[];
  performanceIncluded: boolean;
  searchConfig: WebSearchConfig;
  siteSettings: SiteSettings;
  singleSignOn: SingleSignOnSettings;
  clientSettings: ClientSettingsRecord[];
}

export type ImportDataParseResult = { type: 'ok'; data: ParsedImportData } | { type: 'invalid'; error: string };

const HOUR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const isLegacyUpstreamIdentity = (value: string): boolean => value.startsWith('openai:') || value.startsWith('copilot:');
const messageFor = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

const parsedBy = <T>(parser: (value: unknown) => T) => z.unknown().transform((value, ctx): T => {
  try {
    return parser(value);
  } catch (cause) {
    ctx.addIssue({ code: 'custom', message: messageFor(cause) });
    return z.NEVER;
  }
});

const parseValue = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(result.error.issues[0]!.message);
  return result.data;
};

const trimmedNonEmpty = z.string().trim().min(1);
const positiveInt = z.number().int().positive();
const nonNegativeSafeInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const isJsonValue = (value: unknown): boolean => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isJsonObject(value) && Object.values(value).every(isJsonValue);
};

const upstreamBaseSchema = z.object({
  id: trimmedNonEmpty.refine(id => !isLegacyUpstreamIdentity(id), { error: 'id must use a raw upstream id, not a legacy provider-prefixed identity' }),
  kind: z.string().refine(isValidUpstreamKind, { error: 'kind must be a valid upstream kind slug' }),
  name: trimmedNonEmpty,
  enabled: z.boolean(),
  usage_refresh_interval_minutes: z.number().int().nonnegative(),
  sort_order: z.number().finite().transform(Math.floor),
  created_at: trimmedNonEmpty,
  updated_at: trimmedNonEmpty,
  option_overrides: parsedBy(parseOptionOverridesWire),
  disabled_public_model_ids: parsedBy(parseDisabledPublicModelIdsWire).optional().default([]),
  proxy_fallback_list: z.array(z.object({ id: z.string(), colos: z.array(z.string()).exactOptional() }))
    .optional()
    .transform(value => normalizeProxyFallbackList(value ?? [])),
  model_prefix: parsedBy(normalizeModelPrefix).optional().default(null),
  hue: parsedBy(normalizeUpstreamHue),
});

const createUpstreamWireSchema = (registry: UpstreamControlPlaneRegistry) => parsedBy((value): ImportedUpstream => {
  if (!isJsonObject(value)) throw new Error('record must be an object');
  if (Object.hasOwn(value, 'enabled_fixes')) {
    throw new Error("legacy 'enabled_fixes' field is no longer supported; re-export from the current deployment");
  }
  if (Object.hasOwn(value, 'flag_overrides')) {
    throw new Error("legacy 'flag_overrides' field is no longer supported; re-export from the current deployment");
  }
  const base = parseValue(upstreamBaseSchema, value);
  const baseRecord = {
    id: base.id,
    kind: base.kind,
    name: base.name,
    enabled: base.enabled,
    usageRefreshIntervalMinutes: base.usage_refresh_interval_minutes,
    sortOrder: base.sort_order,
    createdAt: base.created_at,
    updatedAt: base.updated_at,
    optionOverrides: base.option_overrides,
    disabledPublicModelIds: base.disabled_public_model_ids,
    proxyFallbackList: base.proxy_fallback_list,
    modelPrefix: base.model_prefix,
    hue: base.hue,
  };

  const registration = registry.find(base.kind);
  // Preserve unregistered plugin upstreams losslessly so backups round-trip
  // cleanly even when the owning plugin is not installed or enabled.
  if (registration === undefined) {
    if (!Object.hasOwn(value, 'config') || !isJsonValue(value.config)) throw new Error('config must be a valid JSON value');
    const rawState = value.state ?? null;
    if (!isJsonValue(rawState)) throw new Error('state must be a valid JSON value');
    const manualModels = value.manual_models === undefined ? undefined : modelsField(value.manual_models, base.kind);
    return {
      record: { ...baseRecord, config: structuredClone(value.config), state: structuredClone(rawState) },
      ...(manualModels === undefined ? {} : { manualModels }),
    };
  }

  const manualModels = registration.validateManualModels?.(value.manual_models);
  const record: UpstreamRecord = {
    ...baseRecord,
    config: value.config,
    state: registration.normalizeImportState !== undefined ? registration.normalizeImportState(value.state) : null,
  };
  const normalizeConfig = registration.normalizeImportConfig ?? registration.normalizeConfig;
  return {
    record: { ...record, config: normalizeConfig(record) },
    ...(manualModels === undefined ? {} : { manualModels }),
  };
});

const proxySchema: z.ZodType<SerializedProxy> = z.object({
  id: trimmedNonEmpty.refine(id => !isDirectFallbackId(id), { error: 'id must not be a reserved direct-transport sentinel' }),
  name: trimmedNonEmpty,
  url: trimmedNonEmpty.superRefine((url, ctx) => {
    try {
      parseProxyUri(url);
    } catch (cause) {
      ctx.addIssue({ code: 'custom', message: `url did not parse: ${messageFor(cause)}` });
    }
  }),
  dial_timeout_seconds: positiveInt.nullable(),
});

const apiKeySchema: z.ZodType<ApiKey> = z.object({
  id: trimmedNonEmpty,
  userId: positiveInt,
  name: trimmedNonEmpty,
  key: trimmedNonEmpty,
  serverSecret: parsedBy(parseServerSecret),
  createdAt: trimmedNonEmpty,
  lastUsedAt: trimmedNonEmpty.exactOptional(),
  enabled: z.boolean(),
  upstreamIds: parsedBy(value => {
    const result = parseUpstreamIdsValue(value);
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }),
  deletedAt: z.string().nullable(),
  dumpRetentionSeconds: z.int().min(1).max(RETENTION_MAX_SECONDS).nullable().optional().default(null),
});

const userSchema: z.ZodType<User> = z.object({
  id: positiveInt,
  username: z.string().regex(USERNAME_PATTERN),
  email: emailSchema.nullable(),
  passwordHash: z.string().startsWith(`${PASSWORD_HASH_SCHEME}$`).nullable(),
  isAdmin: z.boolean(),
  deletedAt: z.string().nullable(),
  createdAt: trimmedNonEmpty,
});

// Keep issuer and subject untrimmed: sign-in matches them byte for byte against ID token claims.
const externalIdentitySchema: z.ZodType<ExternalIdentity> = z.object({
  issuer: z.string().min(1),
  subject: z.string().min(1),
  userId: positiveInt,
  providerUsername: z.string(),
  idTokenClaims: z.record(z.string(), z.unknown()),
  createdAt: trimmedNonEmpty,
});

const userPreferencesSchema = z.object({
  userId: positiveInt,
  preferences: parsedBy(parseUserPreferences),
});

const clientSettingsRecordSchema: z.ZodType<ClientSettingsRecord> = z.object({
  scope: z.enum(CLIENT_SETTINGS_OVERRIDE_SCOPES),
  scopeId: trimmedNonEmpty,
  settings: parsedBy(parseClientSettingsOverrides),
}).strict().superRefine((record, ctx) => {
  if (record.scope === 'global' && record.scopeId !== 'global') {
    ctx.addIssue({ code: 'custom', message: "global clientSettings scopeId must be 'global'" });
  }
  if (record.scope === 'user' && !/^[1-9]\d*$/.test(record.scopeId)) {
    ctx.addIssue({ code: 'custom', message: 'user clientSettings scopeId must be a positive integer string' });
  }
});

const groupTransferSchema = z.object({
  id: positiveInt,
  name: z.string().min(1).max(64),
  hue: z.int().min(0).max(359),
  createdAt: trimmedNonEmpty,
  deletedAt: z.string().nullable(),
  memberIds: z.array(positiveInt).refine(ids => new Set(ids).size === ids.length, { error: 'memberIds contains duplicates' }),
}).strict();

const usageSchema: z.ZodType<UsageRecord> = z.object({
  keyId: z.string().min(1),
  model: z.string().min(1),
  upstream: z.string().refine(id => !isLegacyUpstreamIdentity(id), { error: 'upstream must use a raw upstream id' }).nullable(),
  hour: z.string().regex(HOUR_PATTERN),
  pricingSelector: z.record(z.string(), z.unknown()).transform((raw, ctx): PricingSelector => {
    try {
      return canonicalizePricingSelector(raw as PricingSelector);
    } catch (cause) {
      ctx.addIssue({ code: 'custom', message: `invalid pricingSelector: ${messageFor(cause)}` });
      return z.NEVER;
    }
  }),
  requests: nonNegativeSafeInt,
  metrics: z.array(z.object({
    metric: z.enum(BILLING_METRICS),
    quantity: z.string(),
    unitPrice: z.string().nullable(),
  })),
}).transform((record, ctx): UsageRecord => {
  try {
    usageMetricRows(record as UsageRecord);
    return record as UsageRecord;
  } catch (cause) {
    ctx.addIssue({ code: 'custom', message: messageFor(cause) });
    return z.NEVER;
  }
});

const searchUsageSchema: z.ZodType<WebSearchUsageRecord> = z.object({
  backend: parsedBy(assertWebSearchBackendName),
  keyId: z.string().min(1),
  action: z.enum(['search', 'fetch_page']),
  hour: z.string().regex(HOUR_PATTERN),
  requests: nonNegativeSafeInt,
});

const performanceBucketSchema = z.object({
  metric: z.enum(['ttft_ms', 'tpot_us']),
  lower: nonNegativeSafeInt,
  upper: nonNegativeSafeInt.nullable(),
  count: nonNegativeSafeInt,
}).refine(bucket => bucket.upper === null || bucket.upper > bucket.lower, {
  error: 'bucket upper bound must exceed lower bound',
});

const performanceSchema: z.ZodType<PerformanceMetricsRecord> = z.object({
  hour: z.string().regex(HOUR_PATTERN),
  keyId: z.string().min(1),
  model: z.string().min(1),
  upstream: z.string().min(1).refine(id => !isLegacyUpstreamIdentity(id)),
  operation: parsedBy(parsePerformanceOperation),
  runtimeLocation: z.string().min(1),
  requests: nonNegativeSafeInt,
  ttftSamplesOk: nonNegativeSafeInt,
  errorsWithOutput: nonNegativeSafeInt,
  errorsNoOutput: nonNegativeSafeInt,
  neutral: nonNegativeSafeInt,
  tpotSamples: nonNegativeSafeInt,
  ttftMsSum: nonNegativeSafeInt,
  tpotUsSum: nonNegativeSafeInt,
  buckets: z.array(performanceBucketSchema),
}).superRefine((record, ctx) => {
  const ttftSamples = record.ttftSamplesOk + record.errorsWithOutput;
  if (ttftSamples + record.errorsNoOutput + record.neutral !== record.requests) {
    ctx.addIssue({ code: 'custom', message: 'ttftSamplesOk + errorsWithOutput + errorsNoOutput + neutral must equal requests' });
    return;
  }
  if (record.tpotSamples > ttftSamples) {
    ctx.addIssue({ code: 'custom', message: 'tpotSamples must not exceed ttftSamplesOk + errorsWithOutput' });
    return;
  }
  const seenBuckets = new Set<string>();
  let ttftBucketCount = 0;
  let tpotBucketCount = 0;
  for (const bucket of record.buckets) {
    const key = `${bucket.metric}:${bucket.lower}`;
    if (seenBuckets.has(key)) {
      ctx.addIssue({ code: 'custom', message: `duplicate bucket entry for {metric: ${bucket.metric}, lower: ${bucket.lower}}` });
      return;
    }
    seenBuckets.add(key);
    if (bucket.metric === 'ttft_ms') ttftBucketCount += bucket.count;
    else tpotBucketCount += bucket.count;
  }
  if (ttftBucketCount !== ttftSamples) {
    ctx.addIssue({ code: 'custom', message: `ttft_ms bucket sum (${ttftBucketCount}) must equal ttftSamplesOk + errorsWithOutput (${ttftSamples})` });
  } else if (tpotBucketCount !== record.tpotSamples) {
    ctx.addIssue({ code: 'custom', message: `tpot_us bucket sum (${tpotBucketCount}) must equal tpotSamples (${record.tpotSamples})` });
  }
});

const upstreamMetricsSchema: z.ZodType<UpstreamMetricRecord> = z.object({
  upstreamId: z.string().min(1),
  name: z.unknown(),
  labels: z.unknown(),
  timestamp: z.int().nonnegative(),
  value: z.number(),
}).strict().transform((record, ctx): UpstreamMetricRecord => {
  try {
    return { ...record, ...normalizeUpstreamMetricIdentity(record.name, record.labels) };
  } catch (cause) {
    ctx.addIssue({ code: 'custom', message: messageFor(cause) });
    return z.NEVER;
  }
});

const passkeySchema: z.ZodType<Passkey> = z.object({
  id: trimmedNonEmpty,
  userId: positiveInt,
  name: passkeyNameSchema,
  publicKey: trimmedNonEmpty,
  counter: nonNegativeSafeInt,
  deviceType: z.enum(PASSKEY_DEVICE_TYPES),
  backedUp: z.boolean(),
  transports: z.array(z.string()),
  aaguid: z.string(),
  createdAt: trimmedNonEmpty,
  lastUsedAt: z.string().nullable(),
}).strict();

const siteSettingsSchema: z.ZodType<SiteSettings> = z.object({
  siteName: z.string().max(64).nullable().transform(value => value == null || value.trim() === '' ? null : value.trim()),
  publicOrigin: publicOriginSchema,
  offloadLargeRequestFields: z.boolean().nullable(),
}).strict();

const parseCollection = <T>(
  label: string,
  schema: z.ZodType<T>,
  value: unknown,
  options?: { optional?: boolean; check?: (record: T, prior: readonly T[]) => string | null },
): { type: 'ok'; records: T[] } | { type: 'invalid'; error: string } => {
  if (options?.optional && value === undefined) return { type: 'ok', records: [] };
  if (!Array.isArray(value)) return { type: 'invalid', error: `invalid ${label}: ${label} must be an array` };
  const records: T[] = [];
  for (let index = 0; index < value.length; index++) {
    const parsed = schema.safeParse(value[index]);
    if (!parsed.success) {
      return { type: 'invalid', error: `invalid ${label} at index ${index}: ${parsed.error.issues[0]!.message}` };
    }
    const checkError = options?.check?.(parsed.data, records);
    if (checkError) return { type: 'invalid', error: `invalid ${label} at index ${index}: ${checkError}` };
    records.push(parsed.data);
  }
  return { type: 'ok', records };
};

const parseUpstreamsCollection = async (
  value: unknown,
  registry: UpstreamControlPlaneRegistry,
  withPluginLease?: WithPluginLease,
): Promise<{ type: 'ok'; records: ImportedUpstream[] } | { type: 'invalid'; error: string }> => {
  const schema = createUpstreamWireSchema(registry);
  if (withPluginLease === undefined) return parseCollection('upstreams', schema, value);
  if (!Array.isArray(value)) return { type: 'invalid', error: 'invalid upstreams: upstreams must be an array' };

  const groups = new Map<string | null, Array<{ index: number; item: unknown }>>();
  for (let index = 0; index < value.length; index++) {
    const item: unknown = value[index];
    const kind = isJsonObject(item) && typeof item.kind === 'string' && isValidUpstreamKind(item.kind) ? item.kind : null;
    const bucket = groups.get(kind) ?? [];
    bucket.push({ index, item });
    groups.set(kind, bucket);
  }

  const slots = new Array<z.ZodSafeParseResult<ImportedUpstream>>(value.length);
  for (const [kind, entries] of groups) {
    const run = () => {
      for (const { index, item } of entries) slots[index] = schema.safeParse(item);
    };
    if (kind === null) run();
    else await withPluginLease({ upstreams: [kind] }, async () => run());
  }

  const records: ImportedUpstream[] = [];
  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index]!;
    if (!slot.success) return { type: 'invalid', error: `invalid upstreams at index ${index}: ${slot.error.issues[0]!.message}` };
    records.push(slot.data);
  }
  return { type: 'ok', records };
};

export const parseImportData = async (
  value: unknown,
  registry: UpstreamControlPlaneRegistry,
  withPluginLease?: WithPluginLease,
): Promise<ImportDataParseResult> => {
  if (!isJsonObject(value)) return { type: 'invalid', error: 'data is required' };

  const apiKeys = parseCollection('apiKeys', apiKeySchema, value.apiKeys);
  if (apiKeys.type === 'invalid') return apiKeys;
  const users = parseCollection('users', userSchema, value.users, {
    check: (user, prior) => prior.some(candidate => candidate.id === user.id) ? `duplicate user id ${user.id}` : null,
  });
  if (users.type === 'invalid') return users;
  if (!users.records.some(user => user.id === SEED_ADMIN_USER_ID)) {
    return { type: 'invalid', error: 'invalid users: payload must include user 1 (the primary administrator)' };
  }
  const userIds = new Set(users.records.map(user => user.id));
  const passwordUserIds = new Set(users.records.filter(user => user.passwordHash !== null).map(user => user.id));
  const externalIdentities = parseCollection('externalIdentities', externalIdentitySchema, value.externalIdentities, {
    check: ({ issuer, subject, userId }, prior) => {
      if (!userIds.has(userId)) return `user ${userId} does not match any user in the payload`;
      if (passwordUserIds.has(userId)) return `user ${userId} signs in through a provider and cannot have a password`;
      if (prior.some(candidate => candidate.userId === userId)) return `duplicate external identity for user ${userId}`;
      return prior.some(candidate => candidate.issuer === issuer && candidate.subject === subject)
        ? `duplicate external identity ${subject} at ${issuer}`
        : null;
    },
  });
  if (externalIdentities.type === 'invalid') return externalIdentities;
  const externalUserIds = new Set(externalIdentities.records.map(identity => identity.userId));
  const passkeys = parseCollection('passkeys', passkeySchema, value.passkeys, {
    check: ({ id, userId }, prior) => {
      if (!userIds.has(userId)) return `user ${userId} does not match any user in the payload`;
      if (externalUserIds.has(userId)) return `user ${userId} signs in through a provider and cannot have passkeys`;
      return prior.some(candidate => candidate.id === id) ? `duplicate passkey id ${id}` : null;
    },
  });
  if (passkeys.type === 'invalid') return passkeys;
  const userPreferences = parseCollection('userPreferences', userPreferencesSchema, value.userPreferences, {
    optional: true,
    check: ({ userId }, prior) => !userIds.has(userId)
      ? `user ${userId} does not match any user in the payload`
      : prior.some(candidate => candidate.userId === userId) ? `duplicate preferences for user ${userId}` : null,
  });
  if (userPreferences.type === 'invalid') return userPreferences;
  const groups = parseCollection('groups', groupTransferSchema, value.groups, {
    check: (group, prior) => {
      if (prior.some(candidate => candidate.id === group.id)) return `duplicate group id ${group.id}`;
      const missing = group.memberIds.find(userId => !userIds.has(userId));
      return missing === undefined ? null : `member user ${missing} does not match any user in the payload`;
    },
  });
  if (groups.type === 'invalid') return groups;
  const groupIds = new Set(groups.records.map(group => group.id));
  const accessRecords = parseCollection('accessRecords', accessRecordInputSchema, value.accessRecords, {
    check: ({ principal }) => (principal.kind === 'user' ? userIds.has(principal.id) : groupIds.has(principal.id))
      ? null
      : `principal ${principal.kind} ${principal.id} does not match the payload`,
  });
  if (accessRecords.type === 'invalid') return accessRecords;
  for (let index = 0; index < apiKeys.records.length; index++) {
    const userId = apiKeys.records[index]!.userId;
    if (!userIds.has(userId)) {
      return { type: 'invalid', error: `invalid apiKeys at index ${index}: user_id ${userId} does not match any user in the payload` };
    }
  }
  const apiKeyIds = new Set(apiKeys.records.map(key => key.id));
  const clientSettings = parseCollection('clientSettings', clientSettingsRecordSchema, value.clientSettings, {
    optional: true,
    check: ({ scope, scopeId }, prior) => {
      if (scope === 'user' && !userIds.has(Number(scopeId))) return `user ${scopeId} does not match any user in the payload`;
      if (scope === 'key' && !apiKeyIds.has(scopeId)) return `api key ${scopeId} does not match any api key in the payload`;
      return prior.some(candidate => candidate.scope === scope && candidate.scopeId === scopeId)
        ? `duplicate clientSettings for ${scope}:${scopeId}`
        : null;
    },
  });
  if (clientSettings.type === 'invalid') return clientSettings;

  const usage = parseCollection('usage', usageSchema, value.usage);
  if (usage.type === 'invalid') return usage;
  const upstreams = await parseUpstreamsCollection(value.upstreams, registry, withPluginLease);
  if (upstreams.type === 'invalid') return upstreams;
  const upstreamIds = new Set<string>();
  for (const entry of upstreams.records) {
    const { id } = entry.record;
    if (upstreamIds.has(id)) return { type: 'invalid', error: `invalid upstreams: duplicate upstream id ${id}` };
    upstreamIds.add(id);
  }
  const proxies = parseCollection('proxies', proxySchema, value.proxies, {
    optional: true,
    check: (proxy, prior) => prior.some(candidate => candidate.id === proxy.id) ? `duplicate proxy id ${proxy.id}` : null,
  });
  if (proxies.type === 'invalid') return proxies;

  const searchUsage = parseCollection('searchUsage', searchUsageSchema, value.searchUsage);
  if (searchUsage.type === 'invalid') return searchUsage;
  const upstreamMetrics = parseCollection('upstreamMetrics', upstreamMetricsSchema, value.upstreamMetrics);
  if (upstreamMetrics.type === 'invalid') return upstreamMetrics;

  let searchConfig: WebSearchConfig;
  try {
    searchConfig = parseWebSearchConfigStrict(value.searchConfig);
  } catch (cause) {
    return { type: 'invalid', error: `invalid searchConfig: ${messageFor(cause)}` };
  }

  const parsedSiteSettings = siteSettingsSchema.safeParse(value.siteSettings);
  if (!parsedSiteSettings.success) {
    return { type: 'invalid', error: `invalid siteSettings: ${parsedSiteSettings.error.issues[0]!.message}` };
  }
  const siteSettings = parsedSiteSettings.data;

  const parsedSingleSignOn = singleSignOnSettingsSchema.safeParse(value.singleSignOn);
  if (!parsedSingleSignOn.success) {
    return { type: 'invalid', error: `invalid singleSignOn: ${parsedSingleSignOn.error.issues[0]!.message}` };
  }
  const singleSignOn = parsedSingleSignOn.data;
  if (singleSignOn.enabled) {
    if (siteSettings.publicOrigin === null) {
      return { type: 'invalid', error: 'invalid singleSignOn: External URL must be configured in siteSettings while single sign-on is enabled' };
    }
    const activeGroupIds = new Set(groups.records.filter(group => group.deletedAt === null).map(group => group.id));
    const missingGroupIds = singleSignOn.defaultGroupIds.filter(id => !activeGroupIds.has(id));
    if (missingGroupIds.length > 0) {
      return { type: 'invalid', error: `invalid singleSignOn: default groups ${missingGroupIds.join(', ')} do not match any active group in the payload` };
    }
  }

  if (typeof value.performanceIncluded !== 'boolean') {
    return { type: 'invalid', error: 'performanceIncluded must be a boolean' };
  }
  if (!value.performanceIncluded && Object.hasOwn(value, 'performance')) {
    return { type: 'invalid', error: 'performance must be omitted unless performanceIncluded is true' };
  }
  let performance: PerformanceMetricsRecord[] = [];
  if (value.performanceIncluded) {
    const parsed = parseCollection('performance', performanceSchema, value.performance);
    if (parsed.type === 'invalid') return parsed;
    performance = parsed.records;
  }

  return {
    type: 'ok',
    data: {
      users: users.records,
      externalIdentities: externalIdentities.records,
      passkeys: passkeys.records,
      userPreferences: userPreferences.records,
      groups: groups.records,
      accessRecords: accessRecords.records,
      apiKeys: apiKeys.records,
      upstreams: upstreams.records,
      proxies: proxies.records,
      usage: usage.records,
      searchUsage: searchUsage.records,
      upstreamMetrics: upstreamMetrics.records,
      performance,
      performanceIncluded: value.performanceIncluded,
      searchConfig,
      siteSettings,
      singleSignOn,
      clientSettings: clientSettings.records,
    },
  };
};
