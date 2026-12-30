import { z } from 'zod';

import { emailSchema, passkeyNameSchema, publicOriginSchema, singleSignOnSettingsSchema, USERNAME_PATTERN } from '../schemas.ts';
import { isRecord } from '../shared/field-validators.ts';
import { PASSWORD_HASH_SCHEME } from '../shared/passwords.ts';
import { parseUpstreamIdsValue } from '../shared/upstream-ids.ts';
import { accessRecordInputSchema } from '@floway-dev/gateway-access-control';
import type { AccessRecordInput } from '@floway-dev/gateway-access-control';
import type { WithUpstreamKind } from '@floway-dev/gateway-catalog';
import {
  CLIENT_SETTINGS_OVERRIDE_SCOPES,
  isWebSearchBackendName,
  parseClientSettingsOverrides,
  parsePerformanceOperation,
  parseUserPreferences,
  PASSKEY_DEVICE_TYPES,
  RETENTION_MAX_SECONDS,
  type PerformanceMetric,
  type PerformanceMetricsRecord,
  type UpstreamMetricRecord,
  type UsageRecord,
  type UserPreferences,
  type WebSearchUsageRecord,
} from '@floway-dev/gateway-contracts';
import type { ApiKey, ClientSettingsRecord, ExternalIdentity, Group, Passkey, QuotaRecord, SingleSignOnSettings, SiteSettings, UsageSettlement, User } from '@floway-dev/gateway-repo';
import { quotaRecordSchema, parseServerSecret, SEED_ADMIN_USER_ID } from '@floway-dev/gateway-repo';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import { parseWebSearchConfigStrict } from '@floway-dev/gateway-web-search';
import {
  BILLING_METRICS,
  type BillingMetric,
  canonicalizePricingSelector,
  parseNonNegativeDecimalString,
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
  type ProxyFallbackEntry,
  type UpstreamModelConfig,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import type { UpstreamControlPlaneRegistry } from '@floway-dev/upstream-control-plane';
import { isValidUpstreamKind, modelsField, normalizeModelPrefix } from '@floway-dev/upstream-shared';

export interface SerializedProxy {
  id: string;
  name: string;
  url: string;
  dial_timeout_seconds: number | null;
}

export interface ParsedImportData {
  users: User[];
  externalIdentities: ExternalIdentity[];
  passkeys: Passkey[];
  userPreferences: Array<{ userId: number; preferences: UserPreferences }>;
  userQuotas: QuotaRecord[];
  groups: Array<Group & { memberIds: number[] }>;
  accessRecords: AccessRecordInput[];
  apiKeys: ApiKey[];
  upstreams: ImportedUpstream[];
  proxies: SerializedProxy[];
  usage: UsageRecord[];
  usageSettlements: UsageSettlement[];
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

const SEARCH_USAGE_HOUR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const LEGACY_UPSTREAM_PREFIXES = ['openai:', 'copilot:'];
const PERFORMANCE_METRICS = ['ttft_ms', 'tpot_us'] as const satisfies readonly PerformanceMetric[];

const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const isLegacyUpstreamIdentity = (value: string): boolean => LEGACY_UPSTREAM_PREFIXES.some(prefix => value.startsWith(prefix));
const messageFor = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
const addIssue = (ctx: z.RefinementCtx, message: string) => ctx.addIssue({ code: 'custom', message });

const parsedBy = <T>(parser: (value: unknown) => T) => z.unknown().transform((value, ctx): T => {
  try {
    return parser(value);
  } catch (cause) {
    addIssue(ctx, messageFor(cause));
    return z.NEVER;
  }
});

const parseValue = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(result.error.issues[0].message);
  return result.data;
};

const recordBoundarySchema = (message: string) => z.object({}, { error: message }).loose();
const parseRecord = (value: unknown, message: string): Record<string, unknown> => parseValue(recordBoundarySchema(message), value);
const objectIncludingArraySchema = (message: string) => z.custom<Record<string, unknown>>(
  value => typeof value === 'object' && value !== null,
  { error: message },
);

const nonEmptyStringSchema = (field: string) => z.string({ error: `${field} must be a string` })
  .transform(value => value.trim())
  .refine(value => value !== '', { error: `${field} must be a non-empty string` });
const nonEmptyStringWithError = (message: string) => z.string({ error: message }).min(1, { error: message });
const nullableStringSchema = (field: string) => z.union([
  z.string(),
  z.null(),
], { error: `${field} must be null or an ISO string` });
const positiveIntegerSchema = (field: string) => z.number({ error: `${field} must be a positive integer` })
  .refine(value => Number.isInteger(value) && value > 0, { error: `${field} must be a positive integer` });
const nonNegativeSafeIntegerSchema = (message: string) => z.number({ error: message })
  .int({ error: message })
  .nonnegative({ error: message })
  .max(Number.MAX_SAFE_INTEGER, { error: message });

const upstreamIdsSchema = parsedBy(value => {
  const result = parseUpstreamIdsValue(value);
  if (!result.ok) throw new Error(result.error);
  return result.value;
});

const proxyFallbackEntrySchema = z.object({
  id: z.string({ error: 'proxy_fallback_list entry .id must be a string' }),
  colos: z.array(z.string({ error: 'proxy_fallback_list entry .colos members must be strings' }), {
    error: 'proxy_fallback_list entry .colos must be an array',
  }).exactOptional(),
}, { error: 'proxy_fallback_list entries must be objects' });

const proxyFallbackListSchema = z.array(proxyFallbackEntrySchema, { error: 'proxy_fallback_list must be an array' })
  .optional()
  .transform((value): ProxyFallbackEntry[] => normalizeProxyFallbackList(value ?? []));

const finiteSortOrderSchema = z.number({ error: 'sort_order must be a finite number' })
  .finite({ error: 'sort_order must be a finite number' });

export interface ImportedUpstream {
  readonly record: UpstreamRecord;
  readonly manualModels?: UpstreamModelConfig[];
}

const isJsonValue = (value: unknown): boolean => {
  if (value === null) return true;
  switch (typeof value) {
  case 'boolean':
  case 'string':
    return true;
  case 'number':
    return Number.isFinite(value);
  case 'object':
    if (Array.isArray(value)) return value.every(isJsonValue);
    return Object.values(value).every(isJsonValue);
  default:
    return false;
  }
};

const createUpstreamWireSchema = (registry: UpstreamControlPlaneRegistry) => parsedBy((value): ImportedUpstream => {
  const wire = parseRecord(value, 'record must be an object');
  if (hasOwn(wire, 'enabled_fixes')) {
    throw new Error("legacy 'enabled_fixes' field is no longer supported; re-export from the current deployment");
  }
  if (hasOwn(wire, 'flag_overrides')) {
    throw new Error("legacy 'flag_overrides' field is no longer supported; re-export from the current deployment");
  }
  if (typeof wire.kind !== 'string' || !isValidUpstreamKind(wire.kind)) {
    throw new Error('kind must be a valid upstream kind slug');
  }
  const kind = wire.kind;
  const registration = registry.find(kind);
  const enabled = parseValue(z.boolean({ error: 'enabled must be a boolean' }), wire.enabled);
  const sortOrder = Math.floor(parseValue(finiteSortOrderSchema, wire.sort_order));
  const id = parseValue(nonEmptyStringSchema('id'), wire.id);
  if (isLegacyUpstreamIdentity(id)) {
    throw new Error('id must use a raw upstream id, not a legacy provider-prefixed identity');
  }

  const baseRecord = {
    id,
    kind,
    name: parseValue(nonEmptyStringSchema('name'), wire.name),
    enabled,
    usageRefreshIntervalMinutes: parseValue(z.number({ error: 'usage_refresh_interval_minutes must be a nonnegative integer' }).int().nonnegative(), wire.usage_refresh_interval_minutes),
    sortOrder,
    createdAt: parseValue(nonEmptyStringSchema('created_at'), wire.created_at),
    updatedAt: parseValue(nonEmptyStringSchema('updated_at'), wire.updated_at),
    optionOverrides: parseValue(parsedBy(parseOptionOverridesWire), wire.option_overrides),
    disabledPublicModelIds: parseValue(parsedBy(parseDisabledPublicModelIdsWire).optional().default([]), wire.disabled_public_model_ids),
    proxyFallbackList: parseValue(proxyFallbackListSchema, wire.proxy_fallback_list),
    modelPrefix: parseValue(parsedBy(normalizeModelPrefix).optional().default(null), wire.model_prefix),
    hue: parseValue(parsedBy(normalizeUpstreamHue), wire.hue),
  };

  // Preserve unregistered plugin upstreams losslessly so backups round-trip
  // cleanly even when the owning plugin is not installed or enabled.
  if (registration === undefined) {
    if (!hasOwn(wire, 'config') || !isJsonValue(wire.config)) {
      throw new Error('config must be a valid JSON value');
    }
    const rawState = wire.state === undefined ? null : wire.state;
    if (!isJsonValue(rawState)) {
      throw new Error('state must be a valid JSON value');
    }
    const manualModels = wire.manual_models !== undefined
      ? modelsField(wire.manual_models, kind)
      : undefined;
    return {
      record: {
        ...baseRecord,
        config: structuredClone(wire.config),
        state: structuredClone(rawState),
      },
      ...(manualModels !== undefined ? { manualModels } : {}),
    };
  }

  const manualModels = registration.validateManualModels !== undefined
    ? registration.validateManualModels(wire.manual_models)
    : undefined;

  const record: UpstreamRecord = {
    ...baseRecord,
    config: wire.config,
    state: registration.normalizeImportState !== undefined ? registration.normalizeImportState(wire.state) : null,
  };
  const normalizeConfig = registration.normalizeImportConfig ?? registration.normalizeConfig;
  return {
    record: { ...record, config: normalizeConfig(record) },
    ...(manualModels !== undefined ? { manualModels } : {}),
  };
});

const proxySchema = parsedBy((value): SerializedProxy => {
  const wire = parseRecord(value, 'record must be an object');
  const id = parseValue(nonEmptyStringSchema('id'), wire.id);
  if (isDirectFallbackId(id)) throw new Error('id must not be a reserved direct-transport sentinel');
  const name = parseValue(nonEmptyStringSchema('name'), wire.name);
  const url = parseValue(nonEmptyStringSchema('url'), wire.url);
  try {
    parseProxyUri(url);
  } catch (cause) {
    throw new Error(`url did not parse: ${messageFor(cause)}`);
  }
  const dialTimeoutSeconds = parseValue(z.union([
    positiveIntegerSchema('dial_timeout_seconds'),
    z.null(),
  ], { error: 'dial_timeout_seconds must be null or a positive integer' }), wire.dial_timeout_seconds);
  return { id, name, url, dial_timeout_seconds: dialTimeoutSeconds };
});

const dumpRetentionSchema = parsedBy((value): number | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > RETENTION_MAX_SECONDS) {
    throw new Error(`dumpRetentionSeconds must be null or a positive integer up to ${RETENTION_MAX_SECONDS}`);
  }
  return value;
});

const apiKeySchema = parsedBy((value): ApiKey => {
  const wire = parseRecord(value, 'record must be an object');
  const enabled = parseValue(z.boolean({ error: 'enabled must be a boolean' }), wire.enabled);
  const upstreamIds = parseValue(upstreamIdsSchema, wire.upstreamIds);
  const userId = parseValue(positiveIntegerSchema('userId'), wire.userId);
  const deletedAt = parseValue(nullableStringSchema('deletedAt'), wire.deletedAt);
  const id = parseValue(nonEmptyStringSchema('id'), wire.id);
  const name = parseValue(nonEmptyStringSchema('name'), wire.name);
  const key = parseValue(nonEmptyStringSchema('key'), wire.key);
  const serverSecret = parseValue(parsedBy(parseServerSecret), wire.serverSecret);
  const createdAt = parseValue(nonEmptyStringSchema('createdAt'), wire.createdAt);
  const lastUsedAt = wire.lastUsedAt === undefined
    ? {}
    : { lastUsedAt: parseValue(nonEmptyStringSchema('lastUsedAt'), wire.lastUsedAt) };
  const dumpRetentionSeconds = parseValue(dumpRetentionSchema.optional().default(null), wire.dumpRetentionSeconds);
  return {
    id,
    userId,
    name,
    key,
    serverSecret,
    createdAt,
    ...lastUsedAt,
    enabled,
    upstreamIds,
    deletedAt,
    dumpRetentionSeconds,
  };
});

const userSchema = z.object({
  id: positiveIntegerSchema('id'),
  username: z.string({ error: 'username must match ^[a-zA-Z0-9_.-]{1,64}$' })
    .regex(USERNAME_PATTERN, { error: 'username must match ^[a-zA-Z0-9_.-]{1,64}$' }),
  email: emailSchema.nullable(),
  passwordHash: z.union([
    z.string().refine(value => value.startsWith(`${PASSWORD_HASH_SCHEME}$`), {
      error: `passwordHash must be null or start with ${PASSWORD_HASH_SCHEME}$`,
    }),
    z.null(),
  ], { error: `passwordHash must be null or start with ${PASSWORD_HASH_SCHEME}$` }),
  isAdmin: z.boolean({ error: 'isAdmin must be a boolean' }),
  deletedAt: nullableStringSchema('deletedAt'),
  createdAt: nonEmptyStringSchema('createdAt'),
});

// Keep issuer and subject untrimmed via nonEmptyStringWithError: sign-in
// matches them byte for byte against ID token claims.
const externalIdentitySchema = z.object({
  issuer: nonEmptyStringWithError('issuer must be a non-empty string'),
  subject: nonEmptyStringWithError('subject must be a non-empty string'),
  userId: positiveIntegerSchema('userId'),
  providerUsername: z.string({ error: 'providerUsername must be a string' }),
  idTokenClaims: z.record(z.string(), z.unknown(), { error: 'idTokenClaims must be a JSON object' }),
  createdAt: nonEmptyStringSchema('createdAt'),
});

const userPreferencesSchema = z.object({
  userId: positiveIntegerSchema('userId'),
  preferences: parsedBy(parseUserPreferences),
});

const clientSettingsRecordSchema = z.object({
  scope: z.enum(CLIENT_SETTINGS_OVERRIDE_SCOPES, {
    error: `scope must be one of ${CLIENT_SETTINGS_OVERRIDE_SCOPES.join(', ')}`,
  }),
  scopeId: nonEmptyStringSchema('scopeId'),
  settings: parsedBy(parseClientSettingsOverrides),
}).strict().superRefine((record, ctx) => {
  if (record.scope === 'global' && record.scopeId !== 'global') {
    addIssue(ctx, "global clientSettings scopeId must be 'global'");
  }
  if (record.scope === 'user' && !/^[1-9]\d*$/.test(record.scopeId)) {
    addIssue(ctx, 'user clientSettings scopeId must be a positive integer string');
  }
});

const groupTransferSchema = z.object({
  id: positiveIntegerSchema('id'),
  name: nonEmptyStringWithError('name must be a non-empty string').max(64, { error: 'name must be 64 characters or fewer' }),
  hue: z.number().int().min(0).max(359),
  createdAt: nonEmptyStringSchema('createdAt'),
  deletedAt: nullableStringSchema('deletedAt'),
  memberIds: z.array(positiveIntegerSchema('memberIds entries')).refine(ids => new Set(ids).size === ids.length, { error: 'memberIds contains duplicates' }),
}).strict();

const sequentialArraySchema = <T>(
  schema: z.ZodType<T>,
  arrayError: string,
  validateRecord?: (record: T, index: number, prior: readonly T[]) => string | null,
) => z.unknown().transform((value, ctx): T[] => {
  const array = z.array(z.unknown(), { error: arrayError }).safeParse(value);
  if (!array.success) {
    addIssue(ctx, array.error.issues[0].message);
    return z.NEVER;
  }

  const records: T[] = [];
  for (let index = 0; index < array.data.length; index++) {
    const result = schema.safeParse(array.data[index]);
    if (!result.success) {
      addIssue(ctx, result.error.issues[0].message);
      return z.NEVER;
    }
    const validationError = validateRecord?.(result.data, index, records);
    if (validationError) {
      addIssue(ctx, validationError);
      return z.NEVER;
    }
    records.push(result.data);
  }
  return records;
});

const metricSchema = z.object({
  metric: z.unknown().transform((value, ctx): BillingMetric => {
    if (typeof value !== 'string' || !BILLING_METRICS.includes(value as BillingMetric)) {
      addIssue(ctx, `unknown usage metric: ${JSON.stringify(value)}`);
      return z.NEVER;
    }
    return value as BillingMetric;
  }),
  quantity: parsedBy(value => parseNonNegativeDecimalString(value, 'metric quantity')),
  unitPrice: z.unknown().transform((value, ctx): string | null => {
    if (value === null) return null;
    try {
      return parseNonNegativeDecimalString(value, 'metric unitPrice');
    } catch (cause) {
      addIssue(ctx, messageFor(cause));
      return z.NEVER;
    }
  }),
}, { error: 'metrics must contain objects' });

const metricsSchema = sequentialArraySchema(
  metricSchema,
  'metrics must be an array',
  (row, _index, prior) => prior.some(candidate => candidate.metric === row.metric)
    ? `duplicate usage metric: ${row.metric}`
    : null,
);

const invalidUsageField = 'record has invalid usage fields';
const usageFieldsSchema = z.object({
  keyId: nonEmptyStringWithError(invalidUsageField),
  model: nonEmptyStringWithError(invalidUsageField),
  upstream: z.union([z.string(), z.null()], { error: invalidUsageField }),
  hour: z.string({ error: invalidUsageField }).regex(SEARCH_USAGE_HOUR_PATTERN, { error: invalidUsageField }),
  requests: nonNegativeSafeIntegerSchema(invalidUsageField),
});

const usageSchema = parsedBy((value): UsageRecord => {
  const wire = parseRecord(value, 'record must be an object');
  const fields = parseValue(usageFieldsSchema, wire);
  if (typeof fields.upstream === 'string' && isLegacyUpstreamIdentity(fields.upstream)) {
    throw new Error('upstream must use a raw upstream id, not a legacy provider-prefixed identity');
  }
  const rawPricingSelector = parseRecord(wire.pricingSelector, 'pricingSelector must be an object');
  let pricingSelector: PricingSelector;
  try {
    pricingSelector = canonicalizePricingSelector(rawPricingSelector as PricingSelector);
  } catch (cause) {
    throw new Error(`invalid pricingSelector: ${messageFor(cause)}`);
  }
  const metrics = parseValue(metricsSchema, wire.metrics);
  return { ...fields, pricingSelector, metrics };
});

const searchUsageSchema = parsedBy((value): WebSearchUsageRecord => {
  const wire = parseValue(objectIncludingArraySchema('record must be an object'), value);
  if (!isWebSearchBackendName(wire.backend)) throw new Error('invalid backend');
  const keyId = parseValue(nonEmptyStringWithError('keyId must be a non-empty string'), wire.keyId);
  const action = parseValue(z.enum(['search', 'fetch_page'], { error: 'action must be "search" or "fetch_page"' }), wire.action);
  const hour = parseValue(z.string({ error: 'hour must be a valid UTC hour (YYYY-MM-DDTHH)' })
    .regex(SEARCH_USAGE_HOUR_PATTERN, { error: 'hour must be a valid UTC hour (YYYY-MM-DDTHH)' }), wire.hour);
  const requests = parseValue(nonNegativeSafeIntegerSchema('requests must be a non-negative safe integer'), wire.requests);
  return { backend: wire.backend, keyId, action, hour, requests };
});

const malformedPerformance = 'record fields are missing or malformed';
const performanceInteger = nonNegativeSafeIntegerSchema(malformedPerformance);
const malformedBucket = 'bucket metric/lower/upper/count fields are missing or malformed';
const performanceBucketSchema = parsedBy(value => {
  const wire = parseValue(objectIncludingArraySchema('bucket is not an object'), value);
  const metric = parseValue(z.enum(PERFORMANCE_METRICS, { error: malformedBucket }), wire.metric);
  const lower = parseValue(nonNegativeSafeIntegerSchema(malformedBucket), wire.lower);
  const upper = parseValue(z.union([
    nonNegativeSafeIntegerSchema('bucket metric/lower/upper/count fields are missing or malformed'),
    z.null(),
  ], { error: malformedBucket }), wire.upper);
  const count = parseValue(nonNegativeSafeIntegerSchema(malformedBucket), wire.count);
  if (upper !== null && upper <= lower) throw new Error(malformedBucket);
  return { metric, lower, upper, count };
});

const performanceBucketsSchema = sequentialArraySchema(
  performanceBucketSchema,
  malformedPerformance,
  (bucket, _index, prior) => prior.some(candidate => candidate.metric === bucket.metric && candidate.lower === bucket.lower)
    ? `duplicate bucket entry for {metric: ${bucket.metric}, lower: ${bucket.lower}}`
    : null,
);

const performanceFieldsSchema = z.object({
  hour: z.string({ error: malformedPerformance }).regex(SEARCH_USAGE_HOUR_PATTERN, { error: malformedPerformance }),
  keyId: nonEmptyStringWithError(malformedPerformance),
  model: nonEmptyStringWithError(malformedPerformance),
  upstream: nonEmptyStringWithError(malformedPerformance).refine(value => !isLegacyUpstreamIdentity(value), { error: malformedPerformance }),
  runtimeLocation: nonEmptyStringWithError(malformedPerformance),
  requests: performanceInteger,
  ttftSamplesOk: performanceInteger,
  errorsWithOutput: performanceInteger,
  errorsNoOutput: performanceInteger,
  neutral: performanceInteger,
  tpotSamples: performanceInteger,
  ttftMsSum: performanceInteger,
  tpotUsSum: performanceInteger,
  buckets: z.array(z.unknown(), { error: malformedPerformance }),
}, { error: malformedPerformance });

const performanceSchema = parsedBy((value): PerformanceMetricsRecord => {
  const wire = parseValue(objectIncludingArraySchema('record is not an object'), value);
  let operation: ReturnType<typeof parsePerformanceOperation>;
  try {
    operation = parsePerformanceOperation(wire.operation);
  } catch {
    throw new Error(malformedPerformance);
  }
  const fields = parseValue(performanceFieldsSchema, wire);
  const ttftSamples = fields.ttftSamplesOk + fields.errorsWithOutput;
  if (ttftSamples + fields.errorsNoOutput + fields.neutral !== fields.requests) {
    throw new Error('ttftSamplesOk + errorsWithOutput + errorsNoOutput + neutral must equal requests');
  }
  if (fields.tpotSamples > ttftSamples) {
    throw new Error('tpotSamples must not exceed ttftSamplesOk + errorsWithOutput');
  }

  const buckets = parseValue(performanceBucketsSchema, fields.buckets);
  let ttftBucketCount = 0;
  let tpotBucketCount = 0;
  for (const bucket of buckets) {
    if (bucket.metric === 'ttft_ms') ttftBucketCount += bucket.count;
    else tpotBucketCount += bucket.count;
  }
  if (ttftBucketCount !== ttftSamples) {
    throw new Error(`ttft_ms bucket sum (${ttftBucketCount}) must equal ttftSamplesOk + errorsWithOutput (${ttftSamples})`);
  }
  if (tpotBucketCount !== fields.tpotSamples) {
    throw new Error(`tpot_us bucket sum (${tpotBucketCount}) must equal tpotSamples (${fields.tpotSamples})`);
  }
  const { buckets: _rawBuckets, ...recordFields } = fields;
  return { ...recordFields, operation, buckets };
});

interface CollectionOptions<T> {
  arrayError: string;
  optional?: boolean;
  validateInput?: (value: unknown, index: number, prior: readonly T[]) => string | null;
  validateRecord?: (record: T, index: number, prior: readonly T[]) => string | null;
}

// Zod reports every invalid array element in one result. Imports historically
// stop at the first record, so parse each element independently after Zod owns
// the array boundary; this retains deterministic index and error precedence.
const parseCollection = <T>(
  label: string,
  schema: z.ZodType<T>,
  value: unknown,
  options: CollectionOptions<T>,
): { type: 'ok'; records: T[] } | { type: 'invalid'; error: string } => {
  if (options.optional && value === undefined) return { type: 'ok', records: [] };
  const array = z.array(z.unknown(), { error: options.arrayError }).safeParse(value);
  if (!array.success) return { type: 'invalid', error: `invalid ${label}: ${array.error.issues[0].message}` };

  const records: T[] = [];
  for (let index = 0; index < array.data.length; index++) {
    const inputValidationError = options.validateInput?.(array.data[index], index, records);
    if (inputValidationError) return { type: 'invalid', error: `invalid ${label} at index ${index}: ${inputValidationError}` };
    const result = schema.safeParse(array.data[index]);
    if (!result.success) {
      return { type: 'invalid', error: `invalid ${label} at index ${index}: ${result.error.issues[0].message}` };
    }
    const recordValidationError = options.validateRecord?.(result.data, index, records);
    if (recordValidationError) return { type: 'invalid', error: `invalid ${label} at index ${index}: ${recordValidationError}` };
    records.push(result.data);
  }
  return { type: 'ok', records };
};

const upstreamMetricWireSchema = z.object({
  upstreamId: z.string().min(1),
  name: z.unknown(),
  labels: z.unknown(),
  timestamp: z.number().int().nonnegative(),
  value: z.number(),
}).strict();
const upstreamMetricsSchema = parsedBy((value): UpstreamMetricRecord => {
  const record = parseValue(upstreamMetricWireSchema, value);
  return { ...record, ...normalizeUpstreamMetricIdentity(record.name, record.labels) };
});

const passkeySchema = z.object({
  id: nonEmptyStringSchema('id'),
  userId: positiveIntegerSchema('userId'),
  name: passkeyNameSchema,
  publicKey: nonEmptyStringSchema('publicKey'),
  counter: nonNegativeSafeIntegerSchema('counter must be a non-negative integer'),
  deviceType: z.enum(PASSKEY_DEVICE_TYPES, { error: 'deviceType must be singleDevice or multiDevice' }),
  backedUp: z.boolean({ error: 'backedUp must be a boolean' }),
  transports: z.array(z.string({ error: 'transports entries must be strings' }), { error: 'transports must be an array' }),
  aaguid: z.string({ error: 'aaguid must be a string' }),
  createdAt: nonEmptyStringSchema('createdAt'),
  lastUsedAt: nullableStringSchema('lastUsedAt'),
}).strict();

// A NULL name is the deployment accepting the built-in default, so the import
// must be able to express it. Trimming matches the write route, which keeps a
// re-import of an export byte-identical.
const siteSettingsSchema = z.object({
  siteName: z.string().max(64).nullable().transform(value => value == null || value.trim() === '' ? null : value.trim()),
  publicOrigin: publicOriginSchema,
  offloadLargeRequestFields: z.boolean().nullable(),
}).strict();

const usageSettlementSchema = z.object({
  id: quotaRecordSchema.shape.id,
  keyId: z.string().min(1),
  upstream: z.string().min(1).nullable(),
  timestamp: z.number().int().nonnegative(),
  spentUsd: quotaRecordSchema.shape.spentUsd,
  unpriced: z.boolean(),
});

const parseUpstreamsCollection = async (
  value: unknown,
  registry: UpstreamControlPlaneRegistry,
  withUpstreamKind?: WithUpstreamKind,
): Promise<{ type: 'ok'; records: ImportedUpstream[] } | { type: 'invalid'; error: string }> => {
  const schema = createUpstreamWireSchema(registry);
  if (withUpstreamKind === undefined) {
    return parseCollection('upstreams', schema, value, { arrayError: 'upstreams must be an array' });
  }

  const array = z.array(z.unknown(), { error: 'upstreams must be an array' }).safeParse(value);
  if (!array.success) return { type: 'invalid', error: `invalid upstreams: ${array.error.issues[0].message}` };

  const groups = new Map<string | null, Array<{ readonly index: number; readonly item: unknown }>>();
  for (let index = 0; index < array.data.length; index++) {
    const item = array.data[index];
    const kind = isRecord(item) && typeof item.kind === 'string' && isValidUpstreamKind(item.kind)
      ? item.kind
      : null;
    let bucket = groups.get(kind);
    if (bucket === undefined) {
      bucket = [];
      groups.set(kind, bucket);
    }
    bucket.push({ index, item });
  }

  type SlotResult = { readonly ok: true; readonly data: ImportedUpstream } | { readonly ok: false; readonly error: string };
  const slots = new Array<SlotResult>(array.data.length);

  for (const [kind, entries] of groups) {
    const parseGroup = (): void => {
      for (const { index, item } of entries) {
        const result = schema.safeParse(item);
        slots[index] = result.success
          ? { ok: true, data: result.data }
          : { ok: false, error: result.error.issues[0].message };
      }
    };
    if (kind === null) {
      parseGroup();
    } else {
      await withUpstreamKind(kind, async () => {
        parseGroup();
      });
    }
  }

  const records: ImportedUpstream[] = [];
  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index]!;
    if (!slot.ok) return { type: 'invalid', error: `invalid upstreams at index ${index}: ${slot.error}` };
    records.push(slot.data);
  }
  return { type: 'ok', records };
};

export const parseImportData = async (
  value: unknown,
  registry: UpstreamControlPlaneRegistry,
  withUpstreamKind?: WithUpstreamKind,
): Promise<ImportDataParseResult> => {
  if (!isRecord(value)) return { type: 'invalid', error: 'data is required' };

  const apiKeys = parseCollection('apiKeys', apiKeySchema, value.apiKeys, { arrayError: 'apiKeys must be an array' });
  if (apiKeys.type === 'invalid') return apiKeys;
  const users = parseCollection('users', userSchema, value.users, {
    arrayError: 'users must be an array',
    validateInput: (input, _index, prior) => {
      try {
        const wire = parseRecord(input, 'record must be an object');
        const id = parseValue(positiveIntegerSchema('id'), wire.id);
        return prior.some(candidate => candidate.id === id) ? `duplicate user id ${id}` : null;
      } catch (cause) {
        return messageFor(cause);
      }
    },
  });
  if (users.type === 'invalid') return users;
  if (!users.records.some(user => user.id === SEED_ADMIN_USER_ID)) {
    return { type: 'invalid', error: 'invalid users: payload must include user 1 (the primary administrator)' };
  }
  const userIds = new Set(users.records.map(user => user.id));
  const passwordUserIds = new Set(users.records.filter(user => user.passwordHash !== null).map(user => user.id));
  const externalIdentities = parseCollection('externalIdentities', externalIdentitySchema, value.externalIdentities, {
    arrayError: 'externalIdentities must be an array',
    validateRecord: ({ issuer, subject, userId }, _index, prior) => {
      if (!userIds.has(userId)) return `user ${userId} does not match any user in the payload`;
      // Password sign-in relies on this: it does not look for an identity.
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
    arrayError: 'passkeys must be an array',
    validateRecord: ({ id, userId }, _index, prior) => {
      if (!userIds.has(userId)) return `user ${userId} does not match any user in the payload`;
      if (externalUserIds.has(userId)) return `user ${userId} signs in through a provider and cannot have passkeys`;
      return prior.some(candidate => candidate.id === id) ? `duplicate passkey id ${id}` : null;
    },
  });
  if (passkeys.type === 'invalid') return passkeys;
  const userPreferences = parseCollection('userPreferences', userPreferencesSchema, value.userPreferences, {
    arrayError: 'userPreferences must be an array',
    optional: true,
    validateInput: (input, _index, prior) => {
      try {
        const wire = parseRecord(input, 'record must be an object');
        const userId = parseValue(positiveIntegerSchema('userId'), wire.userId);
        if (!userIds.has(userId)) return `user ${userId} does not match any user in the payload`;
        return prior.some(candidate => candidate.userId === userId) ? `duplicate preferences for user ${userId}` : null;
      } catch (cause) {
        return messageFor(cause);
      }
    },
  });
  if (userPreferences.type === 'invalid') return userPreferences;
  const userQuotas = parseCollection('userQuotas', quotaRecordSchema, value.userQuotas, { arrayError: 'userQuotas must be an array', optional: true });
  if (userQuotas.type === 'invalid') return userQuotas;
  const activeUserIds = new Set(users.records.filter(user => user.deletedAt === null).map(user => user.id));
  const quotaIds = new Set<string>();
  const quotaScopes = new Set<string>();
  for (const quota of userQuotas.records) {
    if (!activeUserIds.has(quota.userId)) return { type: 'invalid', error: 'invalid userQuotas: quota must belong to an active user in the payload' };
    const scope = JSON.stringify([quota.userId, quota.upstreamId]);
    if (quotaIds.has(quota.id) || quotaScopes.has(scope)) return { type: 'invalid', error: 'invalid userQuotas: duplicate quota id or scope' };
    quotaIds.add(quota.id);
    quotaScopes.add(scope);
  }
  const groups = parseCollection('groups', groupTransferSchema, value.groups, {
    arrayError: 'groups must be an array',
    validateInput: (input, _index, prior) => {
      try {
        const wire = parseRecord(input, 'record must be an object');
        const id = parseValue(positiveIntegerSchema('id'), wire.id);
        return prior.some(candidate => candidate.id === id) ? `duplicate group id ${id}` : null;
      } catch (cause) {
        return messageFor(cause);
      }
    },
  });
  if (groups.type === 'invalid') return groups;
  for (let groupIndex = 0; groupIndex < groups.records.length; groupIndex++) {
    for (const userId of groups.records[groupIndex].memberIds) {
      if (!userIds.has(userId)) {
        return { type: 'invalid', error: `invalid groups at index ${groupIndex}: member user ${userId} does not match any user in the payload` };
      }
    }
  }
  const groupIds = new Set(groups.records.map(group => group.id));
  const accessRecords = parseCollection('accessRecords', accessRecordInputSchema, value.accessRecords, {
    arrayError: 'accessRecords must be an array',
  });
  if (accessRecords.type === 'invalid') return accessRecords;
  for (let index = 0; index < accessRecords.records.length; index++) {
    const principal = accessRecords.records[index].principal;
    const exists = principal.kind === 'user' ? userIds.has(principal.id) : groupIds.has(principal.id);
    if (!exists) {
      return { type: 'invalid', error: `invalid accessRecords at index ${index}: principal ${principal.kind} ${principal.id} does not match the payload` };
    }
  }
  for (let index = 0; index < apiKeys.records.length; index++) {
    if (!userIds.has(apiKeys.records[index].userId)) {
      return { type: 'invalid', error: `invalid apiKeys at index ${index}: user_id ${apiKeys.records[index].userId} does not match any user in the payload` };
    }
  }
  const apiKeyIds = new Set(apiKeys.records.map(key => key.id));
  const clientSettings = parseCollection('clientSettings', clientSettingsRecordSchema, value.clientSettings, {
    arrayError: 'clientSettings must be an array',
    optional: true,
    validateRecord: ({ scope, scopeId }, _index, prior) => {
      if (scope === 'user' && !userIds.has(Number(scopeId))) {
        return `user ${scopeId} does not match any user in the payload`;
      }
      if (scope === 'key' && !apiKeyIds.has(scopeId)) {
        return `api key ${scopeId} does not match any api key in the payload`;
      }
      return prior.some(candidate => candidate.scope === scope && candidate.scopeId === scopeId)
        ? `duplicate clientSettings for ${scope}:${scopeId}`
        : null;
    },
  });
  if (clientSettings.type === 'invalid') return clientSettings;

  const usage = parseCollection('usage', usageSchema, value.usage, { arrayError: 'usage must be an array' });
  if (usage.type === 'invalid') return usage;
  const settlements = parseCollection('usageSettlements', usageSettlementSchema, value.usageSettlements, {
    arrayError: 'usageSettlements must be an array', optional: true,
  });
  if (settlements.type === 'invalid') return settlements;
  if (new Set(settlements.records.map(record => record.id)).size !== settlements.records.length) {
    return { type: 'invalid', error: 'invalid usageSettlements: duplicate settlement id' };
  }
  const upstreams = await parseUpstreamsCollection(value.upstreams, registry, withUpstreamKind);
  if (upstreams.type === 'invalid') return upstreams;
  const upstreamIds = new Map<string, number>();
  for (let index = 0; index < upstreams.records.length; index++) {
    const id = upstreams.records[index].record.id;
    const prior = upstreamIds.get(id);
    if (prior !== undefined) {
      return { type: 'invalid', error: `invalid upstreams: duplicate upstream id ${id} at indexes ${prior} and ${index}` };
    }
    upstreamIds.set(id, index);
  }
  const proxies = parseCollection('proxies', proxySchema, value.proxies, { arrayError: 'proxies must be an array', optional: true });
  if (proxies.type === 'invalid') return proxies;
  const proxyIds = new Map<string, number>();
  for (let index = 0; index < proxies.records.length; index++) {
    const prior = proxyIds.get(proxies.records[index].id);
    if (prior !== undefined) {
      return { type: 'invalid', error: `invalid proxies: duplicate proxy id ${proxies.records[index].id} at indexes ${prior} and ${index}` };
    }
    proxyIds.set(proxies.records[index].id, index);
  }

  const searchUsage = parseCollection('searchUsage', searchUsageSchema, value.searchUsage, { arrayError: 'searchUsage must be an array' });
  if (searchUsage.type === 'invalid') return searchUsage;
  const upstreamMetrics = parseCollection('upstreamMetrics', upstreamMetricsSchema, value.upstreamMetrics, { arrayError: 'upstreamMetrics must be an array' });
  if (upstreamMetrics.type === 'invalid') return upstreamMetrics;

  let searchConfig: WebSearchConfig;
  try {
    searchConfig = parseWebSearchConfigStrict(value.searchConfig);
  } catch (cause) {
    return { type: 'invalid', error: `invalid searchConfig: ${messageFor(cause)}` };
  }

  let siteSettings: SiteSettings;
  try {
    siteSettings = parseValue(siteSettingsSchema, value.siteSettings);
  } catch (cause) {
    return { type: 'invalid', error: `invalid siteSettings: ${messageFor(cause)}` };
  }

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
  if (!value.performanceIncluded && hasOwn(value, 'performance')) {
    return { type: 'invalid', error: 'performance must be omitted unless performanceIncluded is true' };
  }
  let performance: PerformanceMetricsRecord[] = [];
  if (value.performanceIncluded) {
    const parsed = parseCollection('performance', performanceSchema, value.performance, { arrayError: 'performance must be an array when included' });
    if (parsed.type === 'invalid') {
      return { type: 'invalid', error: parsed.error.replace(/^invalid performance at index /, 'invalid performance record at index ') };
    }
    performance = parsed.records;
  }

  return {
    type: 'ok',
    data: {
      users: users.records,
      externalIdentities: externalIdentities.records,
      passkeys: passkeys.records,
      userPreferences: userPreferences.records,
      userQuotas: userQuotas.records,
      groups: groups.records,
      accessRecords: accessRecords.records,
      apiKeys: apiKeys.records,
      upstreams: upstreams.records,
      proxies: proxies.records,
      usage: usage.records,
      usageSettlements: settlements.records,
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
