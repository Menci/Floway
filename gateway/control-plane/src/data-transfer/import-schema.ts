import { z } from 'zod';

import { emailSchema, passkeyNameSchema, publicOriginSchema, singleSignOnSettingsSchema, USERNAME_PATTERN } from '../schemas.ts';
import { PASSWORD_HASH_SCHEME } from '../shared/passwords.ts';
import { parseUpstreamIdsValue } from '../shared/upstream-ids.ts';
import { accessRecordInputSchema } from '@floway-dev/gateway-access-control';
import type { AccessRecordInput } from '@floway-dev/gateway-access-control';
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
import type { WithPluginLease } from '@floway-dev/gateway-plugins-shared';
import type { ApiKey, ClientSettingsRecord, ExternalIdentity, Group, Passkey, SingleSignOnSettings, SiteSettings, User } from '@floway-dev/gateway-repo';
import { parseServerSecret, SEED_ADMIN_USER_ID } from '@floway-dev/gateway-repo';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import { parseWebSearchConfigStrict } from '@floway-dev/gateway-web-search';
import { isJsonObject } from '@floway-dev/json-shared';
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

const SEARCH_USAGE_HOUR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}$/;
const LEGACY_UPSTREAM_PREFIXES = ['openai:', 'copilot:'];
const PERFORMANCE_METRICS = ['ttft_ms', 'tpot_us'] as const satisfies readonly PerformanceMetric[];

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

const parseRecord = (value: unknown, message: string): Record<string, unknown> => {
  if (!isJsonObject(value)) throw new Error(message);
  return value;
};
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

const enabledSchema = z.boolean({ error: 'enabled must be a boolean' });
const idSchema = nonEmptyStringSchema('id');
const nameSchema = nonEmptyStringSchema('name');
const createdAtSchema = nonEmptyStringSchema('created_at');
const updatedAtSchema = nonEmptyStringSchema('updated_at');
const refreshIntervalSchema = z.number({ error: 'usage_refresh_interval_minutes must be a nonnegative integer' }).int().nonnegative();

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
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isJsonObject(value) && Object.values(value).every(isJsonValue);
};

const createUpstreamWireSchema = (registry: UpstreamControlPlaneRegistry) => parsedBy((value): ImportedUpstream => {
  const wire = parseRecord(value, 'record must be an object');
  if (Object.hasOwn(wire, 'enabled_fixes')) {
    throw new Error("legacy 'enabled_fixes' field is no longer supported; re-export from the current deployment");
  }
  if (Object.hasOwn(wire, 'flag_overrides')) {
    throw new Error("legacy 'flag_overrides' field is no longer supported; re-export from the current deployment");
  }
  if (typeof wire.kind !== 'string' || !isValidUpstreamKind(wire.kind)) {
    throw new Error('kind must be a valid upstream kind slug');
  }
  const kind = wire.kind;
  const registration = registry.find(kind);
  const enabled = parseValue(enabledSchema, wire.enabled);
  const sortOrder = Math.floor(parseValue(finiteSortOrderSchema, wire.sort_order));
  const id = parseValue(idSchema, wire.id);
  if (isLegacyUpstreamIdentity(id)) {
    throw new Error('id must use a raw upstream id, not a legacy provider-prefixed identity');
  }

  const baseRecord = {
    id,
    kind,
    name: parseValue(nameSchema, wire.name),
    enabled,
    usageRefreshIntervalMinutes: parseValue(refreshIntervalSchema, wire.usage_refresh_interval_minutes),
    sortOrder,
    createdAt: parseValue(createdAtSchema, wire.created_at),
    updatedAt: parseValue(updatedAtSchema, wire.updated_at),
    optionOverrides: parseOptionOverridesWire(wire.option_overrides),
    disabledPublicModelIds: parseDisabledPublicModelIdsWire(wire.disabled_public_model_ids),
    proxyFallbackList: parseValue(proxyFallbackListSchema, wire.proxy_fallback_list),
    modelPrefix: normalizeModelPrefix(wire.model_prefix),
    hue: normalizeUpstreamHue(wire.hue),
  };

  // Preserve unregistered plugin upstreams losslessly so backups round-trip
  // cleanly even when the owning plugin is not installed or enabled.
  if (registration === undefined) {
    if (!Object.hasOwn(wire, 'config') || !isJsonValue(wire.config)) {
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

  const manualModels = registration.validateManualModels?.(wire.manual_models);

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

const proxySchema = z.object({
  id: idSchema.refine(id => !isDirectFallbackId(id), { error: 'id must not be a reserved direct-transport sentinel' }),
  name: nameSchema,
  url: nonEmptyStringSchema('url').superRefine((url, ctx) => {
    try {
      parseProxyUri(url);
    } catch (cause) {
      addIssue(ctx, `url did not parse: ${messageFor(cause)}`);
    }
  }),
  dial_timeout_seconds: z.union([
    positiveIntegerSchema('dial_timeout_seconds'),
    z.null(),
  ], { error: 'dial_timeout_seconds must be null or a positive integer' }),
}, { error: 'record must be an object' });

const apiKeySchema = z.object({
  enabled: enabledSchema,
  upstreamIds: upstreamIdsSchema,
  userId: positiveIntegerSchema('userId'),
  deletedAt: nullableStringSchema('deletedAt'),
  id: idSchema,
  name: nameSchema,
  key: nonEmptyStringSchema('key'),
  serverSecret: parsedBy(parseServerSecret),
  createdAt: nonEmptyStringSchema('createdAt'),
  lastUsedAt: nonEmptyStringSchema('lastUsedAt').optional(),
  dumpRetentionSeconds: z.custom<number>(
    value => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= RETENTION_MAX_SECONDS,
    { error: `dumpRetentionSeconds must be null or a positive integer up to ${RETENTION_MAX_SECONDS}` },
  ).nullable().default(null),
}, { error: 'record must be an object' }).transform((row): ApiKey => ({
  id: row.id,
  userId: row.userId,
  name: row.name,
  key: row.key,
  serverSecret: row.serverSecret,
  createdAt: row.createdAt,
  ...(row.lastUsedAt === undefined ? {} : { lastUsedAt: row.lastUsedAt }),
  enabled: row.enabled,
  upstreamIds: row.upstreamIds,
  deletedAt: row.deletedAt,
  dumpRetentionSeconds: row.dumpRetentionSeconds,
}));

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
  key: (record: T) => string,
  duplicate: (record: T) => string,
) => parsedBy(value => {
  if (!Array.isArray(value)) throw new Error(arrayError);
  const seen = new Set<string>();
  return Array.from(value, item => {
    const record = parseValue(schema, item);
    const id = key(record);
    if (seen.has(id)) throw new Error(duplicate(record));
    seen.add(id);
    return record;
  });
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
  unitPrice: parsedBy(value => parseNonNegativeDecimalString(value, 'metric unitPrice')).nullable(),
}, { error: 'metrics must contain objects' });

const metricsSchema = sequentialArraySchema(
  metricSchema,
  'metrics must be an array',
  row => row.metric,
  row => `duplicate usage metric: ${row.metric}`,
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

const invalidHour = 'hour must be a valid UTC hour (YYYY-MM-DDTHH)';
const searchUsageSchema = objectIncludingArraySchema('record must be an object').pipe(z.object({
  backend: z.custom<WebSearchUsageRecord['backend']>(isWebSearchBackendName, { error: 'invalid backend' }),
  keyId: nonEmptyStringWithError('keyId must be a non-empty string'),
  action: z.enum(['search', 'fetch_page'], { error: 'action must be "search" or "fetch_page"' }),
  hour: z.string({ error: invalidHour }).regex(SEARCH_USAGE_HOUR_PATTERN, { error: invalidHour }),
  requests: nonNegativeSafeIntegerSchema('requests must be a non-negative safe integer'),
}, { error: 'invalid backend' }));

const malformedPerformance = 'record fields are missing or malformed';
const performanceInteger = nonNegativeSafeIntegerSchema(malformedPerformance);
const malformedBucket = 'bucket metric/lower/upper/count fields are missing or malformed';
const bucketInteger = nonNegativeSafeIntegerSchema(malformedBucket);
const performanceBucketFields = z.object({
  metric: z.enum(PERFORMANCE_METRICS, { error: malformedBucket }),
  lower: bucketInteger,
  upper: bucketInteger.nullable(),
  count: bucketInteger,
}, { error: malformedBucket }).refine(
  bucket => bucket.upper === null || bucket.upper > bucket.lower,
  { error: malformedBucket },
);
const performanceBucketSchema = objectIncludingArraySchema('bucket is not an object').pipe(performanceBucketFields);

const performanceBucketsSchema = sequentialArraySchema(
  performanceBucketSchema,
  malformedPerformance,
  bucket => `${bucket.metric}:${bucket.lower}`,
  bucket => `duplicate bucket entry for {metric: ${bucket.metric}, lower: ${bucket.lower}}`,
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
  buckets: z.custom<unknown[]>(Array.isArray, { error: malformedPerformance }),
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
  id: idSchema,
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

class InvalidImport extends Error {}

const invalid = (label: string, detail: string): never => {
  throw new InvalidImport(`invalid ${label}: ${detail}`);
};

const validate = <T>(label: string, result: z.ZodSafeParseResult<T>): T =>
  result.success ? result.data : invalid(label, result.error.issues[0].message);

const uniqueIds = <T>(kind: 'proxy' | 'upstream', records: readonly T[], getId: (item: T) => string) => {
  const positions = new Map<string, number>();
  for (const [index, record] of records.entries()) {
    const id = getId(record);
    const prior = positions.get(id);
    if (prior !== undefined) {
      invalid(kind === 'proxy' ? 'proxies' : 'upstreams', `duplicate ${kind} id ${id} at indexes ${prior} and ${index}`);
    }
    positions.set(id, index);
  }
};

// Acquire each kind once. Report errors in input order even when a later record
// was parsed under an earlier lease.
const readUpstreams = async (
  value: unknown,
  registry: UpstreamControlPlaneRegistry,
  withPluginLease?: WithPluginLease,
): Promise<ImportedUpstream[]> => {
  if (!Array.isArray(value)) return invalid('upstreams', 'upstreams must be an array');
  const schema = createUpstreamWireSchema(registry);
  const rows: unknown[] = value;
  const at = (index: number) => `upstreams at index ${index}`;
  if (!withPluginLease) return Array.from(rows, (item, i) => validate(at(i), schema.safeParse(item)));

  const slots = new Array<z.ZodSafeParseResult<ImportedUpstream>>(rows.length);
  const groups = Map.groupBy(rows.keys(), index => {
    const item = rows[index];
    return isJsonObject(item) && typeof item.kind === 'string' && isValidUpstreamKind(item.kind) ? item.kind : null;
  });
  for (const [kind, indexes] of groups) {
    const parse = () => {
      for (const index of indexes) slots[index] = schema.safeParse(rows[index]);
    };
    if (kind === null) parse();
    else await withPluginLease({ upstreams: [kind] }, async () => parse());
  }
  return slots.map((result, i) => validate(at(i), result));
};

const readImport = async (
  value: Record<string, unknown>,
  registry: UpstreamControlPlaneRegistry,
  withPluginLease?: WithPluginLease,
): Promise<ParsedImportData> => {
  // The first invalid row wins. Identity conflicts in users, groups and
  // preferences are checked even before parsing the rest of the same row.
  const collection = <T>(
    name: keyof ParsedImportData,
    schema: z.ZodType<T>,
    options?: {
      optional?: boolean;
      before?: (input: unknown, label: string) => void;
      check?: (record: T, label: string) => void;
    },
  ): T[] => {
    const rows = value[name];
    if (options?.optional && rows === undefined) return [];
    const performance = name === 'performance';
    if (!Array.isArray(rows)) return invalid(name, `${name} must be an array${performance ? ' when included' : ''}`);
    return Array.from(rows, (input: unknown, i) => {
      const label = `${name}${performance ? ' record' : ''} at index ${i}`;
      options?.before?.(input, label);
      const record = validate(label, schema.safeParse(input));
      options?.check?.(record, label);
      return record;
    });
  };
  const userIds = new Set<number>();
  const groupIds = new Set<number>();
  const preferences = new Set<number>();
  const identify = (ids: Set<number>, kind: 'user' | 'group' | 'preferences') => {
    const field = kind === 'preferences' ? 'userId' : 'id';
    const numericId = positiveIntegerSchema(field);
    return (input: unknown, label: string) => {
      if (!isJsonObject(input)) return invalid(label, 'record must be an object');
      const id = validate(label, numericId.safeParse(input[field]));
      if (kind === 'preferences') requireUser(id, label);
      if (ids.has(id)) invalid(label, kind === 'preferences' ? `duplicate preferences for user ${id}` : `duplicate ${kind} id ${id}`);
      ids.add(id);
    };
  };
  const requireUser = (id: number, label: string) => {
    if (!userIds.has(id)) invalid(label, `user ${id} does not match any user in the payload`);
  };
  const apiKeys = collection('apiKeys', apiKeySchema);
  const users = collection('users', userSchema, { before: identify(userIds, 'user') });
  if (!userIds.has(SEED_ADMIN_USER_ID)) invalid('users', 'payload must include user 1 (the primary administrator)');
  const passwordUserIds = new Set(users.filter(user => user.passwordHash !== null).map(user => user.id));
  const externalUserIds = new Set<number>();
  const identities = new Set<string>();
  const externalIdentities = collection('externalIdentities', externalIdentitySchema, {
    check: ({ userId, issuer, subject }, label) => {
      requireUser(userId, label);
      if (passwordUserIds.has(userId)) invalid(label, `user ${userId} signs in through a provider and cannot have a password`);
      if (externalUserIds.has(userId)) invalid(label, `duplicate external identity for user ${userId}`);
      const key = JSON.stringify([issuer, subject]);
      if (identities.has(key)) invalid(label, `duplicate external identity ${subject} at ${issuer}`);
      identities.add(key);
      externalUserIds.add(userId);
    },
  });
  const passkeyIds = new Set<string>();
  const passkeys = collection('passkeys', passkeySchema, {
    check: ({ id, userId }, label) => {
      requireUser(userId, label);
      if (externalUserIds.has(userId)) invalid(label, `user ${userId} signs in through a provider and cannot have passkeys`);
      if (passkeyIds.has(id)) invalid(label, `duplicate passkey id ${id}`);
      passkeyIds.add(id);
    },
  });
  const userPreferences = collection('userPreferences', userPreferencesSchema, {
    optional: true,
    before: identify(preferences, 'preferences'),
  });
  const groups = collection('groups', groupTransferSchema, { before: identify(groupIds, 'group') });
  for (const [i, group] of groups.entries()) {
    for (const id of group.memberIds) {
      if (!userIds.has(id)) invalid(`groups at index ${i}`, `member user ${id} does not match any user in the payload`);
    }
  }
  const accessRecords = collection('accessRecords', accessRecordInputSchema);
  for (const [i, { principal }] of accessRecords.entries()) {
    const ids = principal.kind === 'user' ? userIds : groupIds;
    if (!ids.has(principal.id)) invalid(`accessRecords at index ${i}`, `principal ${principal.kind} ${principal.id} does not match the payload`);
  }
  for (const [i, { userId }] of apiKeys.entries()) {
    if (!userIds.has(userId)) invalid(`apiKeys at index ${i}`, `user_id ${userId} does not match any user in the payload`);
  }
  const apiKeyIds = new Set(apiKeys.map(key => key.id));
  const scopes = new Set<string>();
  const clientSettings = collection('clientSettings', clientSettingsRecordSchema, {
    optional: true,
    check: ({ scope, scopeId }, label) => {
      if (scope === 'user' && !userIds.has(Number(scopeId))) invalid(label, `user ${scopeId} does not match any user in the payload`);
      if (scope === 'key' && !apiKeyIds.has(scopeId)) invalid(label, `api key ${scopeId} does not match any api key in the payload`);
      const key = `${scope}:${scopeId}`;
      if (scopes.has(key)) invalid(label, `duplicate clientSettings for ${key}`);
      scopes.add(key);
    },
  });

  const usage = collection('usage', usageSchema);
  const upstreams = await readUpstreams(value.upstreams, registry, withPluginLease);
  uniqueIds('upstream', upstreams, item => item.record.id);
  const proxies = collection('proxies', proxySchema, { optional: true });
  uniqueIds('proxy', proxies, proxy => proxy.id);
  const searchUsage = collection('searchUsage', searchUsageSchema);
  const upstreamMetrics = collection('upstreamMetrics', upstreamMetricsSchema);
  const searchConfig = validate('searchConfig', parsedBy(parseWebSearchConfigStrict).safeParse(value.searchConfig));
  const siteSettings = validate('siteSettings', siteSettingsSchema.safeParse(value.siteSettings));
  const singleSignOn = validate('singleSignOn', singleSignOnSettingsSchema.safeParse(value.singleSignOn));
  if (singleSignOn.enabled) {
    if (siteSettings.publicOrigin === null) invalid('singleSignOn', 'External URL must be configured in siteSettings while single sign-on is enabled');
    const active = new Set(groups.filter(group => group.deletedAt === null).map(group => group.id));
    const missing = singleSignOn.defaultGroupIds.filter(id => !active.has(id));
    if (missing.length) invalid('singleSignOn', `default groups ${missing.join(', ')} do not match any active group in the payload`);
  }

  const { performanceIncluded } = value;
  if (typeof performanceIncluded !== 'boolean') throw new InvalidImport('performanceIncluded must be a boolean');
  if (!performanceIncluded && Object.hasOwn(value, 'performance')) {
    throw new InvalidImport('performance must be omitted unless performanceIncluded is true');
  }
  return {
    users,
    externalIdentities,
    passkeys,
    userPreferences,
    groups,
    accessRecords,
    apiKeys,
    upstreams,
    proxies,
    usage,
    searchUsage,
    upstreamMetrics,
    performance: performanceIncluded ? collection('performance', performanceSchema) : [],
    performanceIncluded,
    searchConfig,
    siteSettings,
    singleSignOn,
    clientSettings,
  };
};

export const parseImportData = async (
  value: unknown,
  registry: UpstreamControlPlaneRegistry,
  withPluginLease?: WithPluginLease,
): Promise<ImportDataParseResult> => {
  if (!isJsonObject(value)) return { type: 'invalid', error: 'data is required' };
  try {
    return { type: 'ok', data: await readImport(value, registry, withPluginLease) };
  } catch (cause) {
    if (cause instanceof InvalidImport) return { type: 'invalid', error: cause.message };
    throw cause;
  }
};
