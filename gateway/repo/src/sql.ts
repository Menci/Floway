import { SqlExpirationSweepsRepo } from './expiration-sweeps-sql.ts';
import { restoreExternalIdentityStatement, SqlExternalIdentitiesRepo } from './external-identities-sql.ts';
import { decodeAliasTargets, decodeAnnouncedMetadata, encodeAliasTargets, encodeAnnouncedMetadata } from './model-alias-codecs.ts';
import { bucketForTtftMs, bucketForTpotUs } from './monitoring/performance-histogram.ts';
import { querySqlPerformanceOverview } from './monitoring/performance-overview-sql.ts';
import { querySqlPerformanceSlices } from './monitoring/performance-slices-sql.ts';
import { querySqlUsageOverview } from './monitoring/usage-overview-sql.ts';
import { SqlOpenAIResponsesItemsRepo, SqlOpenAIResponsesSnapshotsRepo } from './openai-responses/state-sql.ts';
import { SqlUpstreamResponsesStateRepo } from './openai-responses/upstream-state-sql.ts';
import { restorePasskeyStatement, SqlPasskeyChallengesRepo, SqlPasskeysRepo } from './passkeys-sql.ts';
import { SqlPluginsRepo } from './plugins-sql.ts';
import { listUsageSettlements, querySqlQuotaUsage, usageSettlementUpsert } from './quota-usage-sql.ts';
import { assertSettlementForUsage } from './quota-usage.ts';
import { SqlScheduledMaintenanceRepo } from './scheduled-maintenance-sql.ts';
import { parseServerSecret } from './server-secret.ts';
import { generateSessionToken } from './session-tokens.ts';
import { SqlSpilledFilesRepo } from './spilled-files-sql.ts';
import { runStatements } from './sql-batch.ts';
import { parseStoredJson } from './stored-json.ts';
import type {
  AccessRecordsRepo,
  ApiKey,
  ApiKeyRepo,
  ApiKeyUpdate,
  ExpirationSweepsRepo,
  ExternalIdentitiesRepo,
  Group,
  GroupMembership,
  GroupWithMembers,
  GroupsRepo,
  BackoffRow,
  ClientSettingsRecord,
  ClientSettingsRepo,
  ModelAliasesRepo,
  ModelAliasRecord,
  PasskeyChallengesRepo,
  PasskeysRepo,
  PerformanceOverviewQueryOptions,
  PerformanceSliceQuery,
  PerformanceRepo,
  PluginsRepo,
  ProxyBackoffRepo,
  ProxyDialBackoffPolicy,
  ProxyRecord,
  ProxyRepo,
  Repo,
  QuotaUsageWindow,
  OpenAIResponsesItemsRepo,
  OpenAIResponsesSnapshotsRepo,
  ScheduledMaintenanceRepo,
  SpilledFilesRepo,
  SingleSignOnRepo,
  SingleSignOnSettings,
  SiteSettings,
  SiteSettingsRepo,
  WebSearchConfigRepo,
  WebSearchUsageRepo,
  Session,
  SessionsRepo,
  UpstreamModelsRepo,
  UpstreamRepo,
  UpstreamResponsesStateRepo,
  UsageOverviewQueryOptions,
  UsageRepo,
  UsageSettlement,
  User,
  UserDirectory,
  UserPreferencesRepo,
  UsersRepo,
  UsersRestoreInput,
} from './types.ts';
import { SqlUpstreamMetricsRepo } from './upstreams/metrics-sql.ts';
import { SqlUpstreamModelsRepo, SqlUpstreamRepo } from './upstreams/models-sql.ts';
import { SqlUserQuotasRepo } from './user-quotas-sql.ts';
import {
  accessScopeDepth,
  accessScopeKey,
  accessScopeOrderGroup,
  canonicalAccessScope,
  AccessRecordConflictError,
  sameModelOrderBoundary,
  type AccessPrincipal,
  type AccessRecord,
  type AccessRecordInput,
  type AccessScope,
  type AccessValues,
  validateAccessRecordInput,
} from '@floway-dev/gateway-access-control';
import {
  type AgentSetupMutation,
  type AgentSetupRecord,
  type AgentSetupRenewal,
  type AgentSetupRepository,
  AgentSetupTokenCollisionError,
} from '@floway-dev/gateway-agent-setup-shared';
import {
  type AliasSelection,
  type AnnouncedMetadata,
  assertWebSearchBackendName,
  compareApiKeysByName,
  defaultUserPreferences,
  parsePerformanceOperation,
  parseStoredClientSettingsOverrides,
  parseStoredUserPreferences,
  serializeClientSettingsOverrides,
  serializeUserPreferences,
  usageMetricRows,
  type ClientSettingsOverrideScope,
  type ClientSettingsOverrides,
  type PerformanceBucketRow,
  type PerformanceDimensions,
  type PerformanceMetric,
  type PerformanceOverviewResult,
  type PerformanceSample,
  type PerformanceMetricsRecord,
  type UsageMetricRecord,
  type UsageOverviewResult,
  type UsageRecord,
  type UserPreferences,
  type WebSearchConfig,
  type WebSearchUsageRecord,
} from '@floway-dev/gateway-contracts';
import type { FileStore, SqlBindValue, SqlDatabase, SqlPreparedStatement } from '@floway-dev/platform';
import {
  addDecimalStrings,
  canonicalPricingSelectorKey,
  parseBillingMetric,
  parseNonNegativeDecimalString,
  parsePricingSelectorKey,
} from '@floway-dev/pricing';
import { parseModelKind } from '@floway-dev/upstream-shared';

interface ApiKeyRow {
  id: string;
  user_id: number;
  name: string;
  key: string;
  server_secret: string;
  created_at: string;
  last_used_at: string | null;
  enabled: number;
  upstream_ids: string | null;
  deleted_at: string | null;
  dump_retention_seconds: number | null;
}

const API_KEY_COLUMNS = 'id, user_id, name, key, server_secret, created_at, last_used_at, enabled, upstream_ids, deleted_at, dump_retention_seconds';

const serializeUpstreamIds = (value: readonly string[] | null): string | null => (value === null ? null : JSON.stringify(value));

// D1 and node:sqlite bind SQLite scalars, not JavaScript booleans. SQLite's
// conditional expressions represent boolean flags as integer 0/1 values.
const sqliteBoolean = (value: boolean): 0 | 1 => value ? 1 : 0;

// Throws on bad data: silently returning null would broaden the row's
// upstream access beyond what the admin set.
const parseUpstreamIds = (raw: string | null, label: string): string[] | null => {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(`upstream_ids JSON is malformed for ${label}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`upstream_ids is not an array for ${label}`);
  if (!parsed.every(item => typeof item === 'string')) throw new Error(`upstream_ids contains non-string entries for ${label}`);
  return parsed as string[];
};

const toApiKey = (row: ApiKeyRow): ApiKey => ({
  id: row.id,
  userId: row.user_id,
  name: row.name,
  key: row.key,
  serverSecret: parseServerSecret(row.server_secret, `api_keys.server_secret for id=${row.id}`),
  createdAt: row.created_at,
  ...(row.last_used_at === null ? {} : { lastUsedAt: row.last_used_at }),
  enabled: row.enabled === 1,
  upstreamIds: parseUpstreamIds(row.upstream_ids, `api_keys.id=${row.id}`),
  deletedAt: row.deleted_at,
  dumpRetentionSeconds: row.dump_retention_seconds,
});

class SqlApiKeyRepo implements ApiKeyRepo {
  constructor(private db: SqlDatabase) {}

  async list(): Promise<ApiKey[]> {
    const { results } = await this.db
      .prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE deleted_at IS NULL`)
      .all<ApiKeyRow>();
    return results.map(toApiKey).sort(compareApiKeysByName);
  }

  async listIncludingDeleted(): Promise<ApiKey[]> {
    const { results } = await this.db
      .prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys`)
      .all<ApiKeyRow>();
    return results.map(toApiKey).sort(compareApiKeysByName);
  }

  async listByUserId(userId: number): Promise<ApiKey[]> {
    const { results } = await this.db
      .prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE user_id = ? AND deleted_at IS NULL`)
      .bind(userId)
      .all<ApiKeyRow>();
    return results.map(toApiKey).sort(compareApiKeysByName);
  }

  async listByUserIdIncludingDeleted(userId: number): Promise<ApiKey[]> {
    const { results } = await this.db
      .prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE user_id = ?`)
      .bind(userId)
      .all<ApiKeyRow>();
    return results.map(toApiKey).sort(compareApiKeysByName);
  }

  async findByRawKey(rawKey: string): Promise<ApiKey | null> {
    const row = await this.db
      .prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE key = ? AND deleted_at IS NULL`)
      .bind(rawKey)
      .first<ApiKeyRow>();
    return row ? toApiKey(row) : null;
  }

  async getById(id: string): Promise<ApiKey | null> {
    const row = await this.db
      .prepare(`SELECT ${API_KEY_COLUMNS} FROM api_keys WHERE id = ? AND deleted_at IS NULL`)
      .bind(id)
      .first<ApiKeyRow>();
    return row ? toApiKey(row) : null;
  }

  async save(key: ApiKey): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO api_keys (${API_KEY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           user_id = excluded.user_id,
           name = excluded.name,
           key = excluded.key,
           server_secret = excluded.server_secret,
           last_used_at = excluded.last_used_at,
           enabled = excluded.enabled,
           upstream_ids = excluded.upstream_ids,
           deleted_at = excluded.deleted_at,
           dump_retention_seconds = excluded.dump_retention_seconds`,
      )
      .bind(
        key.id,
        key.userId,
        key.name,
        key.key,
        key.serverSecret,
        key.createdAt,
        key.lastUsedAt ?? null,
        key.enabled ? 1 : 0,
        serializeUpstreamIds(key.upstreamIds),
        key.deletedAt,
        key.dumpRetentionSeconds,
      )
      .run();
  }

  async update(id: string, patch: ApiKeyUpdate): Promise<ApiKey | null> {
    const hasName = sqliteBoolean(patch.name !== undefined);
    const hasKey = sqliteBoolean(patch.key !== undefined);
    const hasEnabled = sqliteBoolean(patch.enabled !== undefined);
    const hasUpstreamIds = sqliteBoolean(patch.upstreamIds !== undefined);
    const hasDumpRetention = sqliteBoolean(patch.dumpRetentionSeconds !== undefined);
    const row = await this.db
      .prepare(
        `UPDATE api_keys
         SET name = CASE WHEN ? THEN ? ELSE name END,
             key = CASE WHEN ? THEN ? ELSE key END,
             enabled = CASE WHEN ? THEN ? ELSE enabled END,
             upstream_ids = CASE WHEN ? THEN ? ELSE upstream_ids END,
             dump_retention_seconds = CASE WHEN ? THEN ? ELSE dump_retention_seconds END
         WHERE id = ? AND deleted_at IS NULL
         RETURNING ${API_KEY_COLUMNS}`,
      )
      .bind(
        hasName ? 1 : 0, patch.name ?? null,
        hasKey ? 1 : 0, patch.key ?? null,
        hasEnabled ? 1 : 0, patch.enabled ? 1 : 0,
        hasUpstreamIds ? 1 : 0, hasUpstreamIds ? serializeUpstreamIds(patch.upstreamIds!) : null,
        hasDumpRetention ? 1 : 0, patch.dumpRetentionSeconds ?? null,
        id,
      )
      .first<ApiKeyRow>();
    return row === null ? null : toApiKey(row);
  }

  async setLastUsedAt(id: string, lastUsedAt: string): Promise<void> {
    await this.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ? AND deleted_at IS NULL')
      .bind(lastUsedAt, id)
      .run();
  }

  async softDelete(id: string): Promise<boolean> {
    const result = await this.db
      .prepare('UPDATE api_keys SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
      .bind(new Date().toISOString(), id)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  async softDeleteByUserId(userId: number): Promise<number> {
    const result = await this.db
      .prepare('UPDATE api_keys SET deleted_at = ? WHERE user_id = ? AND deleted_at IS NULL')
      .bind(new Date().toISOString(), userId)
      .run();
    return result.meta.changes ?? 0;
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM api_keys').run();
  }
}

interface UserRow {
  id: number;
  username: string;
  email: string | null;
  password_hash: string | null;
  is_admin: number;
  created_at: string;
  deleted_at: string | null;
}

const USER_COLUMNS = 'id, username, email, password_hash, is_admin, created_at, deleted_at';

const toUser = (row: UserRow): User => ({
  id: row.id,
  username: row.username,
  email: row.email,
  passwordHash: row.password_hash,
  isAdmin: row.is_admin === 1,
  createdAt: row.created_at,
  deletedAt: row.deleted_at,
});

const saveUserStatement = (db: SqlDatabase, user: User) => db.prepare(
  `INSERT INTO users (${USER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)
   ON CONFLICT (id) DO UPDATE SET
     username = excluded.username,
     email = excluded.email,
     password_hash = excluded.password_hash,
     is_admin = excluded.is_admin,
     deleted_at = excluded.deleted_at`,
).bind(user.id, user.username, user.email, user.passwordHash, user.isAdmin ? 1 : 0, user.createdAt, user.deletedAt);

class SqlUsersRepo implements UsersRepo {
  constructor(private db: SqlDatabase) {}

  async list(): Promise<User[]> {
    const { results } = await this.db
      .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE deleted_at IS NULL ORDER BY id`)
      .all<UserRow>();
    return results.map(toUser);
  }

  async listIncludingDeleted(): Promise<User[]> {
    const { results } = await this.db
      .prepare(`SELECT ${USER_COLUMNS} FROM users ORDER BY id`)
      .all<UserRow>();
    return results.map(toUser);
  }

  async getById(id: number): Promise<User | null> {
    const row = await this.db
      .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ? AND deleted_at IS NULL`)
      .bind(id)
      .first<UserRow>();
    return row ? toUser(row) : null;
  }

  async findByUsername(username: string): Promise<User | null> {
    const row = await this.db
      .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE username = ? AND deleted_at IS NULL`)
      .bind(username)
      .first<UserRow>();
    return row ? toUser(row) : null;
  }

  async findByEmail(email: string): Promise<User | null> {
    const row = await this.db
      .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE email = ? AND deleted_at IS NULL`)
      .bind(email)
      .first<UserRow>();
    return row ? toUser(row) : null;
  }

  async createNewUser(template: Omit<User, 'id'>): Promise<User> {
    // INSERT ... SELECT computes id = MAX(id) + 1 in one statement, so
    // concurrent admin creates serialize on D1's per-database write lock and
    // pick distinct ids.
    const row = await this.db
      .prepare(
        `INSERT INTO users (id, username, email, password_hash, is_admin, created_at, deleted_at)
         SELECT COALESCE(MAX(id), 0) + 1, ?, ?, ?, ?, ?, ? FROM users
         RETURNING id`,
      )
      .bind(
        template.username,
        template.email,
        template.passwordHash,
        template.isAdmin ? 1 : 0,
        template.createdAt,
        template.deletedAt,
      )
      .first<{ id: number }>();
    if (!row) throw new Error('createNewUser: insert returned no rows');
    return { ...template, id: row.id };
  }

  async save(user: User, groupIds?: readonly number[]): Promise<void> {
    const save = saveUserStatement(this.db, user);
    await runStatements(this.db, [save, ...(groupIds === undefined ? [] : userGroupStatements(this.db, user.id, groupIds))]);
  }

  async softDelete(id: number): Promise<boolean> {
    const result = await this.db
      .prepare('UPDATE users SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
      .bind(new Date().toISOString(), id)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }
}

interface GroupRow {
  id: number;
  name: string;
  hue: number;
  created_at: string;
  deleted_at: string | null;
}

const GROUP_COLUMNS = 'id, name, hue, created_at, deleted_at';
const toGroup = (row: GroupRow): Group => ({
  id: row.id,
  name: row.name,
  hue: row.hue,
  createdAt: row.created_at,
  deletedAt: row.deleted_at,
});

const userGroupStatements = (db: SqlDatabase, userId: number, groupIds: readonly number[]) => {
  const ids = JSON.stringify(groupIds);
  return [
    db.prepare(`DELETE FROM group_members WHERE user_id = ?
      AND group_id NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`).bind(userId, ids),
    db.prepare(`INSERT OR IGNORE INTO group_members (group_id, user_id, created_at)
      SELECT DISTINCT CAST(value AS INTEGER), ?, ? FROM json_each(?)`)
      .bind(userId, new Date().toISOString(), ids),
  ];
};

const saveGroupStatement = (db: SqlDatabase, group: Group) => db.prepare(
  `INSERT INTO groups (${GROUP_COLUMNS}) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT (id) DO UPDATE SET name = excluded.name, hue = excluded.hue, deleted_at = excluded.deleted_at`,
).bind(group.id, group.name, group.hue, group.createdAt, group.deletedAt);

const groupMemberStatements = (db: SqlDatabase, groupId: number, userIds: readonly number[]) => {
  const ids = JSON.stringify(userIds);
  return [
    db.prepare(`DELETE FROM group_members WHERE group_id = ?
      AND user_id NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`).bind(groupId, ids),
    db.prepare(`INSERT OR IGNORE INTO group_members (group_id, user_id, created_at)
      SELECT ?, CAST(value AS INTEGER), ? FROM json_each(?) GROUP BY value`)
      .bind(groupId, new Date().toISOString(), ids),
  ];
};

class SqlGroupsRepo implements GroupsRepo {
  constructor(private db: SqlDatabase) {}

  async list(): Promise<Group[]> {
    const { results } = await this.db.prepare(`SELECT ${GROUP_COLUMNS} FROM groups WHERE deleted_at IS NULL ORDER BY id`).all<GroupRow>();
    return results.map(toGroup);
  }

  async listIncludingDeleted(): Promise<Group[]> {
    const { results } = await this.db.prepare(`SELECT ${GROUP_COLUMNS} FROM groups ORDER BY id`).all<GroupRow>();
    return results.map(toGroup);
  }

  async getById(id: number): Promise<Group | null> {
    const row = await this.db.prepare(`SELECT ${GROUP_COLUMNS} FROM groups WHERE id = ? AND deleted_at IS NULL`).bind(id).first<GroupRow>();
    return row ? toGroup(row) : null;
  }

  async findByName(name: string): Promise<Group | null> {
    const row = await this.db.prepare(`SELECT ${GROUP_COLUMNS} FROM groups WHERE name = ? AND deleted_at IS NULL`).bind(name).first<GroupRow>();
    return row ? toGroup(row) : null;
  }

  async create(name: string, hue: number): Promise<Group> {
    const now = new Date().toISOString();
    const row = await this.db.prepare(
      `INSERT INTO groups (id, name, hue, created_at, deleted_at)
       SELECT COALESCE(MAX(id), 0) + 1, ?, ?, ?, NULL FROM groups
       RETURNING ${GROUP_COLUMNS}`,
    ).bind(name, hue, now).first<GroupRow>();
    if (!row) throw new Error('groups.create: insert returned no rows');
    return toGroup(row);
  }

  async save(group: Group): Promise<void> {
    await saveGroupStatement(this.db, group).run();
  }

  async restore(groups: readonly GroupWithMembers[]): Promise<void> {
    if (groups.length === 0) return;
    if (!this.db.batch) throw new Error('groups.restore requires atomic SQL batch support');
    // Release the imported IDs' names inside the same batch so valid renames
    // and name swaps never depend on the order of records in the backup.
    await this.db.batch([
      this.db.prepare('UPDATE groups SET deleted_at = ? WHERE id IN (SELECT value FROM json_each(?))')
        .bind(new Date().toISOString(), JSON.stringify(groups.map(group => group.id))),
      ...groups.flatMap(group => [saveGroupStatement(this.db, group), ...groupMemberStatements(this.db, group.id, group.memberIds)]),
    ]);
  }

  async softDelete(id: number): Promise<boolean> {
    const existing = await this.getById(id);
    if (!existing) return false;
    await runStatements(this.db, [
      this.db.prepare('DELETE FROM group_members WHERE group_id = ?').bind(id),
      this.db.prepare('UPDATE groups SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').bind(new Date().toISOString(), id),
    ]);
    return true;
  }

  async listMemberships(): Promise<Map<number, number[]>> {
    const { results } = await this.db.prepare('SELECT group_id, user_id FROM group_members ORDER BY group_id, user_id').all<{ group_id: number; user_id: number }>();
    const members = new Map<number, number[]>();
    for (const row of results) {
      const ids = members.get(row.group_id);
      if (ids) ids.push(row.user_id);
      else members.set(row.group_id, [row.user_id]);
    }
    return members;
  }

  async setMember(groupId: number, userId: number, included: boolean): Promise<void> {
    if (included) {
      await this.db.prepare(`INSERT OR IGNORE INTO group_members (group_id, user_id, created_at)
        SELECT groups.id, users.id, ? FROM groups CROSS JOIN users
        WHERE groups.id = ? AND users.id = ? AND groups.deleted_at IS NULL AND users.deleted_at IS NULL`)
        .bind(new Date().toISOString(), groupId, userId).run();
    } else {
      await this.db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').bind(groupId, userId).run();
    }
  }

  async replaceUserGroups(userId: number, groupIds: readonly number[]): Promise<void> {
    await runStatements(this.db, userGroupStatements(this.db, userId, groupIds));
  }

  async listMemberIds(groupId: number): Promise<number[]> {
    const { results } = await this.db.prepare('SELECT user_id FROM group_members WHERE group_id = ? ORDER BY user_id')
      .bind(groupId).all<{ user_id: number }>();
    return results.map(row => row.user_id);
  }

  async listIdsByUserId(userId: number): Promise<number[]> {
    const { results } = await this.db.prepare(
      `SELECT group_members.group_id
       FROM group_members JOIN groups ON groups.id = group_members.group_id
       WHERE group_members.user_id = ? AND groups.deleted_at IS NULL
       ORDER BY group_members.group_id`,
    ).bind(userId).all<{ group_id: number }>();
    return results.map(row => row.group_id);
  }

  async listIdsByUserIds(userIds: readonly number[]): Promise<Map<number, number[]>> {
    const result = new Map<number, number[]>(userIds.map(id => [id, []]));
    if (userIds.length === 0) return result;
    const { results } = await this.db.prepare(
      `SELECT group_members.user_id, group_members.group_id
       FROM group_members JOIN groups ON groups.id = group_members.group_id
       WHERE group_members.user_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
         AND groups.deleted_at IS NULL
       ORDER BY group_members.user_id, group_members.group_id`,
    ).bind(JSON.stringify([...new Set(userIds)])).all<{ user_id: number; group_id: number }>();
    for (const row of results) result.get(row.user_id)!.push(row.group_id);
    return result;
  }

  async replaceMembers(groupId: number, userIds: readonly number[]): Promise<void> {
    await runStatements(this.db, groupMemberStatements(this.db, groupId, userIds));
  }

  async deleteMembershipsByUserId(userId: number): Promise<number> {
    const result = await this.db.prepare('DELETE FROM group_members WHERE user_id = ?').bind(userId).run();
    return result.meta.changes!;
  }

  async deleteAll(): Promise<void> {
    await runStatements(this.db, [this.db.prepare('DELETE FROM group_members'), this.db.prepare('DELETE FROM groups')]);
  }
}

interface AccessRecordRow {
  id: number;
  principal_type: string;
  principal_id: number;
  scope_json: string;
  sort_order: number;
  values_json: string;
  created_at: string;
  updated_at: string;
}

const ACCESS_RECORD_COLUMNS = 'id, principal_type, principal_id, scope_json, sort_order, values_json, created_at, updated_at';

const parseAccessRecord = (row: AccessRecordRow): AccessRecord => {
  if (row.principal_type !== 'user' && row.principal_type !== 'group') throw new Error(`Unknown access principal type ${row.principal_type}`);
  const input: AccessRecordInput = {
    principal: { kind: row.principal_type, id: row.principal_id },
    scope: JSON.parse(row.scope_json) as AccessScope,
    sortOrder: row.sort_order,
    values: JSON.parse(row.values_json) as AccessValues,
  };
  validateAccessRecordInput(input);
  return { id: row.id, ...input, createdAt: row.created_at, updatedAt: row.updated_at };
};

class SqlAccessRecordsRepo implements AccessRecordsRepo {
  constructor(private db: SqlDatabase) {}

  private assertOrderAvailable(input: AccessRecordInput, existing: readonly AccessRecord[], excludingId?: number): void {
    if (existing.some(record => record.id !== excludingId && accessScopeKey(record.scope) === accessScopeKey(input.scope))) {
      throw new AccessRecordConflictError('Access record already exists for this principal and scope');
    }
    if (input.scope.kind !== 'upstreamModel') return;
    const duplicateOrder = existing.find(record =>
      record.id !== excludingId
      && accessScopeDepth(record.scope) === accessScopeDepth(input.scope)
      && accessScopeOrderGroup(record.scope) === accessScopeOrderGroup(input.scope)
      && record.sortOrder === input.sortOrder);
    if (duplicateOrder) throw new AccessRecordConflictError(`Access record sortOrder ${input.sortOrder} is already used at this scope level`);
  }

  async list(): Promise<AccessRecord[]> {
    const { results } = await this.db.prepare(`SELECT ${ACCESS_RECORD_COLUMNS} FROM access_records ORDER BY principal_type, principal_id, sort_order, id`).all<AccessRecordRow>();
    return results.map(parseAccessRecord);
  }

  async getById(id: number): Promise<AccessRecord | null> {
    const row = await this.db.prepare(`SELECT ${ACCESS_RECORD_COLUMNS} FROM access_records WHERE id = ?`).bind(id).first<AccessRecordRow>();
    return row ? parseAccessRecord(row) : null;
  }

  listByPrincipal(principal: AccessPrincipal): Promise<AccessRecord[]> {
    return this.listByPrincipals([principal]);
  }

  async listByPrincipals(principals: readonly AccessPrincipal[]): Promise<AccessRecord[]> {
    if (principals.length === 0) return [];
    const { results } = await this.db.prepare(
      `WITH wanted(principal_type, principal_id) AS MATERIALIZED (
         SELECT json_extract(value, '$.kind'), CAST(json_extract(value, '$.id') AS INTEGER)
         FROM json_each(?)
       )
       SELECT ${ACCESS_RECORD_COLUMNS} FROM access_records
       JOIN wanted USING (principal_type, principal_id)
       ORDER BY principal_type, principal_id, sort_order, id`,
    ).bind(JSON.stringify(principals)).all<AccessRecordRow>();
    return results.map(parseAccessRecord);
  }

  async save(input: AccessRecordInput): Promise<AccessRecord> {
    validateAccessRecordInput(input);
    const scope = canonicalAccessScope(input.scope);
    const existing = await this.listByPrincipal(input.principal);
    const current = existing.find(record => accessScopeKey(record.scope) === accessScopeKey(scope));
    this.assertOrderAvailable({ ...input, scope }, existing, current?.id);
    const now = new Date().toISOString();
    const scopeJson = JSON.stringify(scope);
    const row = await this.db.prepare(
      `INSERT INTO access_records (principal_type, principal_id, scope_json, scope_key, sort_order, values_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (principal_type, principal_id, scope_key) DO UPDATE SET
         scope_json = excluded.scope_json,
         sort_order = excluded.sort_order,
         values_json = excluded.values_json,
         updated_at = excluded.updated_at
       RETURNING ${ACCESS_RECORD_COLUMNS}`,
    ).bind(input.principal.kind, input.principal.id, scopeJson, accessScopeKey(scope), input.sortOrder, JSON.stringify(input.values), now, now)
      .first<AccessRecordRow>();
    if (!row) throw new Error('accessRecords.save: write returned no rows');
    return parseAccessRecord(row);
  }

  async replace(id: number, input: AccessRecordInput): Promise<AccessRecord | null> {
    validateAccessRecordInput(input);
    const current = await this.getById(id);
    if (current === null) return null;
    const sortOrder = sameModelOrderBoundary(current, input) ? current.sortOrder : input.sortOrder;
    const next = { ...input, scope: canonicalAccessScope(input.scope) };
    this.assertOrderAvailable({ ...next, sortOrder }, await this.listByPrincipal(input.principal), id);
    // An edit must not undo a drag committed while its dialog was open. Read
    // the surviving rank from the row again at the atomic write boundary.
    const row = await this.db.prepare(
      `UPDATE access_records SET
         principal_type = ?, principal_id = ?, scope_json = ?, scope_key = ?,
         sort_order = CASE
           WHEN principal_type = ? AND principal_id = ?
             AND json_extract(scope_json, '$.kind') = 'upstreamModel'
             AND json_extract(scope_json, '$.upstreamId') = ?
           THEN sort_order ELSE ? END,
         values_json = ?, updated_at = ?
       WHERE id = ?
       RETURNING ${ACCESS_RECORD_COLUMNS}`,
    ).bind(
      input.principal.kind,
      input.principal.id,
      JSON.stringify(next.scope),
      accessScopeKey(next.scope),
      input.principal.kind,
      input.principal.id,
      input.scope.kind === 'upstreamModel' ? input.scope.upstreamId : null,
      sortOrder,
      JSON.stringify(input.values),
      new Date().toISOString(),
      id,
    ).first<AccessRecordRow>();
    return row ? parseAccessRecord(row) : null;
  }

  async reorderModel(upstreamId: string, expectedIds: readonly number[], ids: readonly number[]): Promise<AccessRecord[] | null> {
    // Materialize the boundary and its original order before updating any row.
    // A single guarded statement prevents partial ranks and stale drag snapshots.
    const { results } = await this.db.prepare(
      `WITH current_ids AS MATERIALIZED (
         SELECT id FROM access_records
         WHERE json_extract(scope_json, '$.kind') = 'upstreamModel'
           AND json_extract(scope_json, '$.upstreamId') = ?
         ORDER BY sort_order, id
       ), valid_order AS MATERIALIZED (
         SELECT json_group_array(id) = ? AS valid FROM current_ids
       ), ranks AS (
         SELECT CAST(value AS INTEGER) AS id, CAST(key AS INTEGER) AS rank FROM json_each(?)
       )
       UPDATE access_records SET
         sort_order = (SELECT rank FROM ranks WHERE ranks.id = access_records.id), updated_at = ?
       WHERE id IN (SELECT id FROM current_ids) AND (SELECT valid FROM valid_order)
       RETURNING ${ACCESS_RECORD_COLUMNS}`,
    ).bind(upstreamId, JSON.stringify(expectedIds), JSON.stringify(ids), new Date().toISOString()).all<AccessRecordRow>();
    return results.length === 0 ? null : results.map(parseAccessRecord);
  }

  async delete(id: number): Promise<boolean> {
    const result = await this.db.prepare('DELETE FROM access_records WHERE id = ?').bind(id).run();
    return (result.meta.changes ?? 0) > 0;
  }

  async deleteByPrincipal(principal: AccessPrincipal): Promise<number> {
    const result = await this.db.prepare('DELETE FROM access_records WHERE principal_type = ? AND principal_id = ?')
      .bind(principal.kind, principal.id).run();
    return result.meta.changes ?? 0;
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM access_records').run();
  }
}

interface SessionRow {
  id: string;
  user_id: number;
  created_at: string;
  last_seen_at: string;
  expires_at: string | null;
}

const SESSION_COLUMNS = 'id, user_id, created_at, last_seen_at, expires_at';

class SqlSessionsRepo implements SessionsRepo {
  constructor(private db: SqlDatabase) {}

  async getByIdAndTouch(id: string): Promise<Session | null> {
    const now = new Date().toISOString();
    const row = await this.db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .bind(id, now)
      .first<SessionRow>();
    if (!row) return null;
    await this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').bind(now, id).run();
    return { id: row.id, userId: row.user_id, createdAt: row.created_at, lastSeenAt: now, expiresAt: row.expires_at };
  }

  async create(userId: number, expiresAt: string | null): Promise<Session> {
    const id = generateSessionToken();
    const now = new Date().toISOString();
    await this.db
      .prepare(`INSERT INTO sessions (${SESSION_COLUMNS}) VALUES (?, ?, ?, ?, ?)`)
      .bind(id, userId, now, now, expiresAt)
      .run();
    return { id, userId, createdAt: now, lastSeenAt: now, expiresAt };
  }

  async deleteExpired(now: string): Promise<number> {
    const result = await this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now).run();
    if (result.meta.changes === undefined) {
      throw new Error('SQLite driver omitted meta.changes for sessions.deleteExpired');
    }
    return result.meta.changes;
  }

  async deleteById(id: string): Promise<boolean> {
    const result = await this.db.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run();
    return (result.meta.changes ?? 0) > 0;
  }

  async deleteByUserId(userId: number): Promise<number> {
    const result = await this.db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
    return result.meta.changes ?? 0;
  }

  async deleteByUserIdExcept(userId: number, exceptId: string): Promise<number> {
    const result = await this.db
      .prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?')
      .bind(userId, exceptId)
      .run();
    return result.meta.changes ?? 0;
  }
}

class SqlUsageRepo implements UsageRepo {
  constructor(private db: SqlDatabase) {}

  private async addMetricWithCompareAndSwap(
    recordIdentity: readonly SqlBindValue[],
    row: UsageMetricRecord,
  ): Promise<void> {
    const identity = [...recordIdentity, row.metric];
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = await this.db.prepare(
        "SELECT quantity FROM usage WHERE key_id = ? AND model = ? AND COALESCE(upstream, '') = COALESCE(?, '') AND hour = ? AND pricing_selector = ? AND metric = ?",
      ).bind(...identity).first<{ quantity: string }>();
      if (!current) {
        const inserted = await this.db.prepare(
          'INSERT OR IGNORE INTO usage (key_id, model, upstream, hour, pricing_selector, metric, quantity, unit_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind(...identity, row.quantity, row.unitPrice).run();
        if (inserted.meta.changes === undefined) throw new Error('SQL runtime did not report inserted usage row count');
        if (inserted.meta.changes > 0) return;
        continue;
      }

      const quantity = addDecimalStrings(current.quantity, row.quantity);
      const updated = await this.db.prepare(
        "UPDATE usage SET quantity = ? WHERE key_id = ? AND model = ? AND COALESCE(upstream, '') = COALESCE(?, '') AND hour = ? AND pricing_selector = ? AND metric = ? AND quantity = ?",
      ).bind(quantity, ...identity, current.quantity).run();
      if (updated.meta.changes === undefined) throw new Error('SQL runtime did not report updated usage row count');
      if (updated.meta.changes > 0) return;
    }
    throw new Error(`Failed to aggregate usage metric ${row.metric} after 100 concurrent updates`);
  }

  async record(record: UsageRecord, settlement?: UsageSettlement): Promise<void> {
    const upstream = record.upstream ?? null;
    const selector = canonicalPricingSelectorKey(record.pricingSelector);
    const identity = [record.keyId, record.model, upstream, record.hour, selector] as const;
    const request = this.db.prepare(
      `INSERT INTO usage_requests (key_id, model, upstream, hour, pricing_selector, requests) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET requests = requests + excluded.requests`,
    ).bind(...identity, record.requests);

    if (settlement !== undefined) assertSettlementForUsage(record, settlement);
    const base = settlement === undefined ? [request] : [request, usageSettlementUpsert(this.db, settlement)];

    let metrics: UsageRecord['metrics'];
    try {
      metrics = usageMetricRows(record);
    } catch (error) {
      await runStatements(this.db, base);
      throw error;
    }

    // The text round trips reject lossy integer casts. Bounding the sum keeps
    // SQLite from promoting overflowing integer addition to REAL.
    // https://sqlite.org/lang_expr.html
    const increments = metrics.map(row => this.db.prepare(
      `INSERT INTO usage (key_id, model, upstream, hour, pricing_selector, metric, quantity, unit_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET quantity = CAST(CAST(usage.quantity AS INTEGER) + CAST(excluded.quantity AS INTEGER) AS TEXT)
       WHERE usage.quantity = CAST(CAST(usage.quantity AS INTEGER) AS TEXT)
         AND excluded.quantity = CAST(CAST(excluded.quantity AS INTEGER) AS TEXT)
         AND CAST(usage.quantity AS INTEGER) <= 9223372036854775807 - CAST(excluded.quantity AS INTEGER)`,
    ).bind(...identity, row.metric, row.quantity, row.unitPrice));
    const results = await runStatements(this.db, [...base, ...increments]);
    const exact = metrics.filter((row, index) => {
      const changes = results[base.length + index].meta.changes;
      if (changes !== 0 && changes !== 1) throw new Error(`Invalid usage metric ${row.metric} change count: ${String(changes)}`);
      return changes === 0;
    });
    await Promise.all(exact.map(row => this.addMetricWithCompareAndSwap(identity, row)));
  }

  async query(opts: { keyIds?: readonly string[]; start: string; end: string }): Promise<UsageRecord[]> {
    const keyIds = opts.keyIds === undefined ? undefined : [...new Set(opts.keyIds)];
    const where = keyIds === undefined
      ? 'hour >= ? AND hour < ?'
      : 'key_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)) AND hour >= ? AND hour < ?';
    const binds = keyIds === undefined
      ? [opts.start, opts.end]
      : [JSON.stringify(keyIds), opts.start, opts.end];
    const [{ results: metrics }, { results: requests }] = await Promise.all([
      this.db.prepare(`SELECT key_id, model, upstream, hour, pricing_selector, metric, quantity, unit_price FROM usage WHERE ${where} ORDER BY rowid`).bind(...binds).all<UsageMetricRow>(),
      this.db.prepare(`SELECT key_id, model, upstream, hour, pricing_selector, requests FROM usage_requests WHERE ${where}`).bind(...binds).all<UsageRequestRow>(),
    ]);
    return assembleUsageRecords(metrics, requests);
  }

  queryOverview(opts: UsageOverviewQueryOptions): Promise<UsageOverviewResult[]> {
    return querySqlUsageOverview(this.db, opts);
  }

  queryQuotaUsage(window: QuotaUsageWindow) {
    return querySqlQuotaUsage(this.db, window);
  }

  async listAll(): Promise<UsageRecord[]> {
    const [{ results: metrics }, { results: requests }] = await Promise.all([
      this.db.prepare('SELECT key_id, model, upstream, hour, pricing_selector, metric, quantity, unit_price FROM usage ORDER BY rowid').all<UsageMetricRow>(),
      this.db.prepare('SELECT key_id, model, upstream, hour, pricing_selector, requests FROM usage_requests').all<UsageRequestRow>(),
    ]);
    return assembleUsageRecords(metrics, requests);
  }

  listSettlements(): Promise<UsageSettlement[]> {
    return listUsageSettlements(this.db);
  }

  async setSettlement(settlement: UsageSettlement): Promise<void> {
    await usageSettlementUpsert(this.db, settlement).run();
  }

  async set(record: UsageRecord): Promise<void> {
    const upstream = record.upstream ?? null;
    const selector = canonicalPricingSelectorKey(record.pricingSelector);
    const statements: SqlPreparedStatement[] = [
      this.db.prepare("DELETE FROM usage WHERE key_id = ? AND model = ? AND COALESCE(upstream, '') = COALESCE(?, '') AND hour = ? AND pricing_selector = ?")
        .bind(record.keyId, record.model, upstream, record.hour, selector),
      ...usageMetricRows(record).map(row => this.db.prepare(
        'INSERT INTO usage (key_id, model, upstream, hour, pricing_selector, metric, quantity, unit_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(record.keyId, record.model, upstream, record.hour, selector, row.metric, row.quantity, row.unitPrice)),
    ];
    statements.push(this.db.prepare(
      `INSERT INTO usage_requests (key_id, model, upstream, hour, pricing_selector, requests) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET requests = excluded.requests`,
    ).bind(record.keyId, record.model, upstream, record.hour, selector, record.requests));
    await runStatements(this.db, statements);
  }

  async deleteAll(): Promise<void> {
    await runStatements(this.db, [this.db.prepare('DELETE FROM usage'), this.db.prepare('DELETE FROM usage_requests'), this.db.prepare('DELETE FROM usage_settlements')]);
  }
}

interface UsageMetricRow {
  key_id: string; model: string; upstream: string | null; hour: string;
  pricing_selector: string; metric: string; quantity: string; unit_price: string | null;
}
interface UsageRequestRow {
  key_id: string; model: string; upstream: string | null; hour: string;
  pricing_selector: string; requests: number;
}

type UsageIdentityRow = Pick<UsageMetricRow, 'key_id' | 'model' | 'upstream' | 'hour' | 'pricing_selector'>;
const usageBucketKey = (row: UsageIdentityRow): string =>
  [row.key_id, row.model, row.upstream ?? '', row.hour, row.pricing_selector].join('\0');

const assembleUsageRecords = (metrics: readonly UsageMetricRow[], requests: readonly UsageRequestRow[]): UsageRecord[] => {
  const byBucket = new Map<string, UsageRecord>();
  const ensureRecord = (row: UsageIdentityRow): UsageRecord => {
    const key = usageBucketKey(row);
    let record = byBucket.get(key);
    if (!record) {
      record = { keyId: row.key_id, model: row.model, upstream: row.upstream, hour: row.hour, pricingSelector: parsePricingSelectorKey(row.pricing_selector), requests: 0, metrics: [] };
      byBucket.set(key, record);
    }
    return record;
  };
  for (const row of metrics) {
    const record = ensureRecord(row);
    const metric = parseBillingMetric(row.metric, 'usage.metric');
    const quantity = parseNonNegativeDecimalString(row.quantity, `usage metric ${metric} quantity`);
    const unitPrice = row.unit_price === null ? null : parseNonNegativeDecimalString(row.unit_price, `usage metric ${metric} unit price`);
    if (quantity !== row.quantity) throw new TypeError(`Stored usage metric ${metric} quantity must be canonical: ${JSON.stringify(row.quantity)}`);
    if (unitPrice !== row.unit_price) throw new TypeError(`Stored usage metric ${metric} unit price must be canonical: ${JSON.stringify(row.unit_price)}`);
    const existing = record.metrics.find(candidate => candidate.metric === metric);
    if (existing) throw new Error(`Duplicate stored usage metric: ${metric}`);
    record.metrics.push({ metric, quantity, unitPrice });
  }
  for (const row of requests) ensureRecord(row).requests = row.requests;
  return [...byBucket.values()].sort((a, b) => a.hour.localeCompare(b.hour));
};

class SqlWebSearchUsageRepo implements WebSearchUsageRepo {
  constructor(private db: SqlDatabase) {}

  async record(args: { backend: WebSearchUsageRecord['backend']; keyId: string; action: WebSearchUsageRecord['action']; hour: string; requests: number }): Promise<void> {
    const validBackend = assertWebSearchBackendName(args.backend);
    await this.db
      .prepare(
        `INSERT INTO search_usage (backend, key_id, action, hour, requests) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (backend, key_id, action, hour) DO UPDATE SET
           requests = requests + excluded.requests`,
      )
      .bind(validBackend, args.keyId, args.action, args.hour, args.requests)
      .run();
  }

  async query(opts: { backend?: WebSearchUsageRecord['backend']; keyId?: string; action?: WebSearchUsageRecord['action']; start: string; end: string }): Promise<WebSearchUsageRecord[]> {
    const filters = ['hour >= ?', 'hour < ?'];
    const binds: SqlBindValue[] = [opts.start, opts.end];
    if (opts.backend) {
      const validBackend = assertWebSearchBackendName(opts.backend);
      filters.unshift('backend = ?');
      binds.unshift(validBackend);
    }
    if (opts.keyId) {
      filters.push('key_id = ?');
      binds.push(opts.keyId);
    }
    if (opts.action) {
      filters.push('action = ?');
      binds.push(opts.action);
    }

    const { results } = await this.db
      .prepare(`SELECT backend, key_id, action, hour, requests FROM search_usage WHERE ${filters.join(' AND ')} ORDER BY hour`)
      .bind(...binds)
      .all<{
      backend: string;
      key_id: string;
      action: string;
      hour: string;
      requests: number;
    }>();
    return results.map(toWebSearchUsageRecord);
  }

  async listAll(): Promise<WebSearchUsageRecord[]> {
    const { results } = await this.db.prepare('SELECT backend, key_id, action, hour, requests FROM search_usage ORDER BY hour').all<{
      backend: string;
      key_id: string;
      action: string;
      hour: string;
      requests: number;
    }>();
    return results.map(toWebSearchUsageRecord);
  }

  async set(record: WebSearchUsageRecord): Promise<void> {
    const backend = assertWebSearchBackendName(record.backend);
    await this.db
      .prepare(
        `INSERT INTO search_usage (backend, key_id, action, hour, requests) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (backend, key_id, action, hour) DO UPDATE SET
           requests = excluded.requests`,
      )
      .bind(backend, record.keyId, record.action, record.hour, record.requests)
      .run();
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM search_usage').run();
  }
}

type PerformanceDimensionRow = {
  hour: string;
  key_id: string;
  model: string;
  upstream: string;
  operation: string;
  runtime_location: string;
};

const performanceDimensionsFromRow = (row: PerformanceDimensionRow): PerformanceDimensions => ({
  hour: row.hour,
  keyId: row.key_id,
  model: row.model,
  upstream: row.upstream,
  operation: parsePerformanceOperation(row.operation),
  runtimeLocation: row.runtime_location,
});

const performanceRecordKey = (dims: PerformanceDimensions): string =>
  `${dims.hour}\0${dims.keyId}\0${dims.model}\0${dims.upstream}\0${dims.operation}\0${dims.runtimeLocation}`;

const performanceDimensionBinds = (dims: PerformanceDimensions): SqlBindValue[] =>
  [dims.hour, dims.keyId, dims.model, dims.upstream, dims.operation, dims.runtimeLocation];

const PERFORMANCE_SUMMARY_COUNT_COLUMNS = ['requests', 'ttft_samples_ok', 'errors_with_output', 'errors_no_output', 'neutral', 'tpot_samples', 'ttft_ms_sum', 'tpot_us_sum'] as const;
type PerformanceSummaryCountColumn = typeof PERFORMANCE_SUMMARY_COUNT_COLUMNS[number];

const buildPerformanceSummarySql = (mode: 'add' | 'set'): string => {
  const dimensionColumns = ['hour', 'key_id', 'model', 'upstream', 'operation', 'runtime_location'] as const;
  const allColumns = [...dimensionColumns, ...PERFORMANCE_SUMMARY_COUNT_COLUMNS];
  const placeholders = allColumns.map(() => '?').join(', ');
  const conflictKey = dimensionColumns.join(', ');
  const updates = PERFORMANCE_SUMMARY_COUNT_COLUMNS
    .map(col => (mode === 'add' ? `${col} = ${col} + excluded.${col}` : `${col} = excluded.${col}`))
    .join(', ');
  return `INSERT INTO performance_summary (${allColumns.join(', ')}) VALUES (${placeholders})
          ON CONFLICT (${conflictKey}) DO UPDATE SET ${updates}`;
};

const PERFORMANCE_SUMMARY_ADD_SQL = buildPerformanceSummarySql('add');
const PERFORMANCE_SUMMARY_SET_SQL = buildPerformanceSummarySql('set');

class SqlPerformanceRepo implements PerformanceRepo {
  constructor(private readonly db: SqlDatabase) {}

  async recordSample(sample: PerformanceSample): Promise<void> {
    const summaryStmt = this.upsertSummary(sample, {
      requests: 1,
      ttft_samples_ok: sample.success ? 1 : 0,
      errors_with_output: sample.success ? 0 : 1,
      errors_no_output: 0,
      neutral: 0,
      tpot_samples: sample.tpotUs === undefined ? 0 : 1,
      ttft_ms_sum: sample.ttftMs,
      tpot_us_sum: sample.tpotUs ?? 0,
    }, 'add');
    const stmts: SqlPreparedStatement[] = [summaryStmt, this.buildBucketStmt(sample, 'ttft_ms', bucketForTtftMs(sample.ttftMs))];
    if (sample.tpotUs !== undefined) stmts.push(this.buildBucketStmt(sample, 'tpot_us', bucketForTpotUs(sample.tpotUs)));
    await runStatements(this.db, stmts);
  }

  async recordZeroOutputError(dims: PerformanceDimensions): Promise<void> {
    await this.upsertSummary(dims, { requests: 1, errors_no_output: 1 }, 'add').run();
  }

  async recordNeutral(dims: PerformanceDimensions): Promise<void> {
    await this.upsertSummary(dims, { requests: 1, neutral: 1 }, 'add').run();
  }

  queryOverview(opts: PerformanceOverviewQueryOptions): Promise<PerformanceOverviewResult> {
    return querySqlPerformanceOverview(this.db, opts);
  }

  querySlices(opts: PerformanceSliceQuery) {
    return querySqlPerformanceSlices(this.db, opts);
  }

  async listAll(): Promise<PerformanceMetricsRecord[]> {
    return await this.rowsFor();
  }

  async set(record: PerformanceMetricsRecord): Promise<void> {
    const summaryStmt = this.upsertSummary(record, {
      requests: record.requests,
      ttft_samples_ok: record.ttftSamplesOk,
      errors_with_output: record.errorsWithOutput,
      errors_no_output: record.errorsNoOutput,
      neutral: record.neutral,
      tpot_samples: record.tpotSamples,
      ttft_ms_sum: record.ttftMsSum,
      tpot_us_sum: record.tpotUsSum,
    }, 'set');

    const deleteStmt = this.db.prepare(
      'DELETE FROM performance_buckets WHERE hour = ? AND key_id = ? AND model = ? AND upstream = ? AND operation = ? AND runtime_location = ?',
    ).bind(...performanceDimensionBinds(record));

    const bucketStmts = record.buckets.map(bucket => this.db.prepare(
      `INSERT INTO performance_buckets (hour, key_id, model, upstream, operation, runtime_location, metric, lower, upper, count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(...performanceDimensionBinds(record), bucket.metric, bucket.lower, bucket.upper, bucket.count));

    await runStatements(this.db, [summaryStmt, deleteStmt, ...bucketStmts]);
  }

  // 'add' takes a partial map because missing columns are a no-op increment.
  // 'set' rewrites the row wholesale, so a missing column would zero the
  // existing value — the overload forces callers to spell out every count.
  private upsertSummary(dims: PerformanceDimensions, counts: Partial<Record<PerformanceSummaryCountColumn, number>>, mode: 'add'): SqlPreparedStatement;
  private upsertSummary(dims: PerformanceDimensions, counts: Record<PerformanceSummaryCountColumn, number>, mode: 'set'): SqlPreparedStatement;
  private upsertSummary(
    dims: PerformanceDimensions,
    counts: Partial<Record<PerformanceSummaryCountColumn, number>>,
    mode: 'add' | 'set',
  ): SqlPreparedStatement {
    const sql = mode === 'add' ? PERFORMANCE_SUMMARY_ADD_SQL : PERFORMANCE_SUMMARY_SET_SQL;
    const countBinds = PERFORMANCE_SUMMARY_COUNT_COLUMNS.map(col => {
      const value = counts[col];
      if (value === undefined) {
        if (mode === 'set') throw new Error(`upsertSummary('set'): missing count column ${col}`);
        return 0;
      }
      return value;
    });
    return this.db.prepare(sql).bind(...performanceDimensionBinds(dims), ...countBinds);
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM performance_buckets').run();
    await this.db.prepare('DELETE FROM performance_summary').run();
  }

  private buildBucketStmt(dims: PerformanceDimensions, metric: PerformanceMetric, edges: { lower: number; upper: number | null }): SqlPreparedStatement {
    return this.db.prepare(
      `INSERT INTO performance_buckets (hour, key_id, model, upstream, operation, runtime_location, metric, lower, upper, count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (hour, key_id, model, upstream, operation, runtime_location, metric, lower) DO UPDATE SET
         count = count + 1`,
    ).bind(...performanceDimensionBinds(dims), metric, edges.lower, edges.upper);
  }

  private async rowsFor(): Promise<PerformanceMetricsRecord[]> {
    const { results: summaryRows } = await this.db.prepare(
      `SELECT hour, key_id, model, upstream, operation, runtime_location, requests, ttft_samples_ok, errors_with_output, errors_no_output, neutral, tpot_samples, ttft_ms_sum, tpot_us_sum
       FROM performance_summary ORDER BY hour`,
    ).all<PerformanceDimensionRow & { requests: number; ttft_samples_ok: number; errors_with_output: number; errors_no_output: number; neutral: number; tpot_samples: number; ttft_ms_sum: number; tpot_us_sum: number }>();

    const records = new Map<string, Omit<PerformanceMetricsRecord, 'buckets'> & { buckets: PerformanceBucketRow[] }>();
    for (const row of summaryRows) {
      const dims = performanceDimensionsFromRow(row);
      records.set(performanceRecordKey(dims), {
        ...dims,
        requests: row.requests,
        ttftSamplesOk: row.ttft_samples_ok,
        errorsWithOutput: row.errors_with_output,
        errorsNoOutput: row.errors_no_output,
        neutral: row.neutral,
        tpotSamples: row.tpot_samples,
        ttftMsSum: row.ttft_ms_sum,
        tpotUsSum: row.tpot_us_sum,
        buckets: [],
      });
    }

    const { results: bucketRows } = await this.db.prepare(
      `SELECT hour, key_id, model, upstream, operation, runtime_location, metric, lower, upper, count
       FROM performance_buckets ORDER BY hour, metric, lower`,
    ).all<PerformanceDimensionRow & { metric: PerformanceMetric; lower: number; upper: number | null; count: number }>();
    for (const row of bucketRows) {
      const dims = performanceDimensionsFromRow(row);
      const key = performanceRecordKey(dims);
      const record = records.get(key);
      // Every write path inserts the summary + buckets atomically, so a bucket
      // row without its summary is a DB invariant violation, not a domain case.
      if (!record) throw new Error(`performance_buckets row has no matching summary for key ${key}`);
      record.buckets.push({ metric: row.metric, lower: row.lower, upper: row.upper, count: row.count });
    }

    return [...records.values()];
  }
}

const toWebSearchUsageRecord = (row: { backend: string; key_id: string; action: string; hour: string; requests: number }): WebSearchUsageRecord => {
  if (row.action !== 'search' && row.action !== 'fetch_page') {
    throw new TypeError(`Invalid search usage action: ${row.action}`);
  }
  return {
    backend: assertWebSearchBackendName(row.backend),
    keyId: row.key_id,
    action: row.action,
    hour: row.hour,
    requests: row.requests,
  };
};

class SqlUserPreferencesRepo implements UserPreferencesRepo {
  constructor(private db: SqlDatabase) {}

  async get(userId: number): Promise<UserPreferences> {
    const row = await this.db
      .prepare('SELECT preferences_json FROM user_preferences WHERE user_id = ?')
      .bind(userId)
      .first<{ preferences_json: string }>();
    return row === null ? { ...defaultUserPreferences } : parseStoredUserPreferences(row.preferences_json, `user_preferences.user_id=${userId}`);
  }

  async save(userId: number, preferences: UserPreferences): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO user_preferences (user_id, preferences_json, updated_at)
         VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT (user_id) DO UPDATE SET
           preferences_json = excluded.preferences_json,
           updated_at = excluded.updated_at`,
      )
      .bind(userId, serializeUserPreferences(preferences))
      .run();
  }

  async listAll(): Promise<Array<{ userId: number; preferences: UserPreferences }>> {
    const { results } = await this.db
      .prepare('SELECT user_id, preferences_json FROM user_preferences ORDER BY user_id')
      .all<{ user_id: number; preferences_json: string }>();
    return results.map(row => ({
      userId: row.user_id,
      preferences: parseStoredUserPreferences(row.preferences_json, `user_preferences.user_id=${row.user_id}`),
    }));
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM user_preferences').run();
  }
}

class SqlSiteSettingsRepo implements SiteSettingsRepo {
  constructor(private db: SqlDatabase) {}

  async get(): Promise<SiteSettings> {
    const row = await this.db
      .prepare('SELECT site_name, public_origin, offload_large_request_fields FROM site_settings WHERE id = 1')
      .first<{ site_name: string | null; public_origin: string | null; offload_large_request_fields: number | null }>();
    if (!row) throw new Error('site_settings singleton row missing');
    return {
      siteName: row.site_name,
      publicOrigin: row.public_origin,
      offloadLargeRequestFields: row.offload_large_request_fields === null
        ? null
        : row.offload_large_request_fields === 1,
    };
  }

  async save(settings: SiteSettings): Promise<void> {
    await this.db
      .prepare(`UPDATE site_settings
         SET site_name = ?, public_origin = ?, offload_large_request_fields = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = 1`)
      .bind(
        settings.siteName,
        settings.publicOrigin,
        settings.offloadLargeRequestFields === null ? null : (settings.offloadLargeRequestFields ? 1 : 0),
      )
      .run();
  }
}

const parseDefaultGroupIds = (raw: string): number[] => {
  const parsed = parseStoredJson<unknown>(raw, 'single_sign_on_settings.default_group_ids_json is malformed');
  if (!Array.isArray(parsed) || !parsed.every(id => typeof id === 'number' && Number.isInteger(id) && id > 0)) {
    throw new Error('single_sign_on_settings.default_group_ids_json must be a JSON array of positive integers');
  }
  return parsed;
};

class SqlSingleSignOnRepo implements SingleSignOnRepo {
  constructor(private db: SqlDatabase) {}

  async get(): Promise<SingleSignOnSettings> {
    const row = await this.db
      .prepare(`SELECT enabled, provider_name, issuer, client_id, client_secret, scopes, default_group_ids_json, session_ttl_hours
         FROM single_sign_on_settings WHERE id = 1`)
      .first<{ enabled: number; provider_name: string; issuer: string; client_id: string; client_secret: string; scopes: string; default_group_ids_json: string; session_ttl_hours: number }>();
    if (!row) throw new Error('single_sign_on_settings singleton row missing');
    return {
      enabled: row.enabled === 1,
      providerName: row.provider_name,
      issuer: row.issuer,
      clientId: row.client_id,
      clientSecret: row.client_secret,
      scopes: row.scopes,
      defaultGroupIds: parseDefaultGroupIds(row.default_group_ids_json),
      sessionTtlHours: row.session_ttl_hours,
    };
  }

  async save(settings: SingleSignOnSettings): Promise<void> {
    await this.db
      .prepare(`UPDATE single_sign_on_settings
         SET enabled = ?, provider_name = ?, issuer = ?, client_id = ?, client_secret = ?, scopes = ?,
             default_group_ids_json = ?, session_ttl_hours = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = 1`)
      .bind(
        settings.enabled ? 1 : 0, settings.providerName, settings.issuer, settings.clientId, settings.clientSecret, settings.scopes,
        JSON.stringify(settings.defaultGroupIds), settings.sessionTtlHours,
      )
      .run();
  }
}

class SqlClientSettingsRepo implements ClientSettingsRepo {
  constructor(private db: SqlDatabase) {}

  async get(scope: ClientSettingsOverrideScope, scopeId: string): Promise<ClientSettingsOverrides> {
    const row = await this.db
      .prepare('SELECT settings_json FROM client_settings WHERE scope = ? AND scope_id = ?')
      .bind(scope, scopeId)
      .first<{ settings_json: string }>();
    return row === null ? {} : parseStoredClientSettingsOverrides(row.settings_json, `client_settings.${scope}:${scopeId}`);
  }

  async getEffectiveLayers(userId: number, apiKeyId: string): Promise<{
    global: ClientSettingsOverrides;
    user: ClientSettingsOverrides;
    key: ClientSettingsOverrides;
  }> {
    const userScopeId = String(userId);
    const { results } = await this.db
      .prepare(
        `SELECT scope, scope_id, settings_json
         FROM client_settings
         WHERE (scope = 'global' AND scope_id = 'global')
            OR (scope = 'user' AND scope_id = ?)
            OR (scope = 'key' AND scope_id = ?)`,
      )
      .bind(userScopeId, apiKeyId)
      .all<{ scope: ClientSettingsOverrideScope; scope_id: string; settings_json: string }>();
    let global: ClientSettingsOverrides = {};
    let user: ClientSettingsOverrides = {};
    let key: ClientSettingsOverrides = {};
    for (const row of results) {
      const parsed = parseStoredClientSettingsOverrides(row.settings_json, `client_settings.${row.scope}:${row.scope_id}`);
      if (row.scope === 'global') global = parsed;
      else if (row.scope === 'user') user = parsed;
      else key = parsed;
    }
    return { global, user, key };
  }

  async listByScope(scope: ClientSettingsOverrideScope, scopeIds: readonly string[]): Promise<Map<string, ClientSettingsOverrides>> {
    const out = new Map<string, ClientSettingsOverrides>();
    if (scopeIds.length === 0) return out;
    const { results } = await this.db
      .prepare(
        `SELECT scope_id, settings_json
         FROM client_settings
         WHERE scope = ?
           AND scope_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      )
      .bind(scope, JSON.stringify([...new Set(scopeIds)]))
      .all<{ scope_id: string; settings_json: string }>();
    for (const row of results) {
      out.set(row.scope_id, parseStoredClientSettingsOverrides(row.settings_json, `client_settings.${scope}:${row.scope_id}`));
    }
    return out;
  }

  async save(scope: ClientSettingsOverrideScope, scopeId: string, settings: ClientSettingsOverrides): Promise<void> {
    const serialized = serializeClientSettingsOverrides(settings);
    if (serialized === null) {
      await this.db
        .prepare('DELETE FROM client_settings WHERE scope = ? AND scope_id = ?')
        .bind(scope, scopeId)
        .run();
      return;
    }
    await this.db
      .prepare(
        `INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
         VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT (scope, scope_id) DO UPDATE SET
           settings_json = excluded.settings_json,
           updated_at = excluded.updated_at`,
      )
      .bind(scope, scopeId, serialized)
      .run();
  }

  async listAll(): Promise<ClientSettingsRecord[]> {
    const { results } = await this.db
      .prepare('SELECT scope, scope_id, settings_json FROM client_settings ORDER BY scope, scope_id')
      .all<{ scope: ClientSettingsOverrideScope; scope_id: string; settings_json: string }>();
    return results.map(row => ({
      scope: row.scope,
      scopeId: row.scope_id,
      settings: parseStoredClientSettingsOverrides(row.settings_json, `client_settings.${row.scope}:${row.scope_id}`),
    }));
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM client_settings').run();
  }
}

class SqlWebSearchConfigRepo implements WebSearchConfigRepo {
  constructor(private db: SqlDatabase) {}

  async get(): Promise<unknown | null> {
    const row = await this.db
      .prepare('SELECT backend, tavily_api_key, microsoft_web_iq_api_key, jina_api_key, passthrough_openai_search, alpha_search_upstream_id, alpha_search_model FROM search_config WHERE id = 1')
      .first<{ backend: string; tavily_api_key: string; microsoft_web_iq_api_key: string; jina_api_key: string; passthrough_openai_search: number; alpha_search_upstream_id: string; alpha_search_model: string }>();
    if (!row) throw new Error('search_config singleton row missing');
    return {
      backend: row.backend,
      tavily: { apiKey: row.tavily_api_key },
      microsoftWebIq: { apiKey: row.microsoft_web_iq_api_key },
      jina: { apiKey: row.jina_api_key },
      passthroughOpenAiSearch: {
        enabled: row.passthrough_openai_search === 1,
        upstreamId: row.alpha_search_upstream_id,
        model: row.alpha_search_model,
      },
    };
  }

  async save(config: WebSearchConfig): Promise<void> {
    const { backend, tavily, microsoftWebIq, jina, passthroughOpenAiSearch } = config;
    await this.db
      .prepare(
        `INSERT INTO search_config (id, backend, tavily_api_key, microsoft_web_iq_api_key, jina_api_key, passthrough_openai_search, alpha_search_upstream_id, alpha_search_model, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT (id) DO UPDATE SET
           backend = excluded.backend,
           tavily_api_key = excluded.tavily_api_key,
           microsoft_web_iq_api_key = excluded.microsoft_web_iq_api_key,
           jina_api_key = excluded.jina_api_key,
           passthrough_openai_search = excluded.passthrough_openai_search,
           alpha_search_upstream_id = excluded.alpha_search_upstream_id,
           alpha_search_model = excluded.alpha_search_model,
           updated_at = excluded.updated_at`,
      )
      .bind(backend, tavily.apiKey, microsoftWebIq.apiKey, jina.apiKey, passthroughOpenAiSearch.enabled ? 1 : 0, passthroughOpenAiSearch.upstreamId, passthroughOpenAiSearch.model)
      .run();
  }
}

class SqlProxyRepo implements ProxyRepo {
  constructor(private db: SqlDatabase) {}

  async list(): Promise<ProxyRecord[]> {
    const { results } = await this.db
      .prepare('SELECT id, name, url, created_at, updated_at, dial_timeout_seconds FROM proxies ORDER BY created_at')
      .all<ProxyRow>();
    return results.map(toProxyRecord);
  }

  async getById(id: string): Promise<ProxyRecord | null> {
    const row = await this.db
      .prepare('SELECT id, name, url, created_at, updated_at, dial_timeout_seconds FROM proxies WHERE id = ?')
      .bind(id)
      .first<ProxyRow>();
    return row ? toProxyRecord(row) : null;
  }

  async insert(input: { id: string; name: string; url: string; dialTimeoutSeconds: number | null }): Promise<ProxyRecord> {
    const now = new Date().toISOString();
    await this.db
      .prepare('INSERT INTO proxies (id, name, url, created_at, updated_at, dial_timeout_seconds) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(input.id, input.name, input.url, now, now, input.dialTimeoutSeconds)
      .run();
    return {
      id: input.id,
      name: input.name,
      url: input.url,
      createdAt: now,
      updatedAt: now,
      dialTimeoutSeconds: input.dialTimeoutSeconds,
    };
  }

  async patch(id: string, patch: { name?: string; url?: string; dialTimeoutSeconds?: number | null }): Promise<{ record: ProxyRecord; urlChanged: boolean } | null> {
    const existing = await this.getById(id);
    if (!existing) return null;

    const nextName = patch.name ?? existing.name;
    const nextUrl = patch.url ?? existing.url;
    // dialTimeoutSeconds is nullable, so distinguish "not in patch" from
    // "set to null" by hasOwn — `??` would collapse a deliberate clear.
    const nextDialTimeout = Object.hasOwn(patch, 'dialTimeoutSeconds') ? patch.dialTimeoutSeconds! : existing.dialTimeoutSeconds;
    const urlChanged = patch.url !== undefined && patch.url !== existing.url;
    const updatedAt = new Date().toISOString();

    await this.db
      .prepare('UPDATE proxies SET name = ?, url = ?, dial_timeout_seconds = ?, updated_at = ? WHERE id = ?')
      .bind(nextName, nextUrl, nextDialTimeout, updatedAt, id)
      .run();

    return {
      record: {
        ...existing,
        name: nextName,
        url: nextUrl,
        dialTimeoutSeconds: nextDialTimeout,
        updatedAt,
      },
      urlChanged,
    };
  }

  async delete(id: string): Promise<boolean> {
    // Conditional delete that refuses to drop a row currently referenced by
    // any upstream's fallback list. The route layer also reads
    // findUpstreamsReferencing before this call to surface a 409 with the
    // referencing ids — folding the same predicate into the DELETE closes
    // the TOCTOU window where an admin PATCHes an upstream to add the
    // reference between the read and the DELETE.
    const result = await this.db
      .prepare(
        `DELETE FROM proxies
         WHERE id = ?
           AND NOT EXISTS (
             SELECT 1 FROM upstreams u, json_each(u.proxy_fallback_list_json) j
             WHERE json_extract(j.value, '$.id') = proxies.id
           )`,
      )
      .bind(id)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM proxies').run();
  }

  async save(record: { id: string; name: string; url: string; dialTimeoutSeconds: number | null }): Promise<void> {
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT INTO proxies (id, name, url, created_at, updated_at, dial_timeout_seconds) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           url = excluded.url,
           updated_at = excluded.updated_at,
           dial_timeout_seconds = excluded.dial_timeout_seconds`,
      )
      .bind(record.id, record.name, record.url, now, now, record.dialTimeoutSeconds)
      .run();
  }

  async findUpstreamsReferencing(proxyId: string): Promise<string[]> {
    // json_each unrolls the upstreams.proxy_fallback_list_json array into
    // virtual rows so the predicate matches by element. Both D1 and
    // node:sqlite ship the json1 extension.
    const { results } = await this.db
      .prepare("SELECT DISTINCT u.id FROM upstreams u, json_each(u.proxy_fallback_list_json) j WHERE json_extract(j.value, '$.id') = ?")
      .bind(proxyId)
      .all<{ id: string }>();
    return results.map(row => row.id);
  }
}

interface ProxyRow {
  id: string;
  name: string;
  url: string;
  created_at: string;
  updated_at: string;
  dial_timeout_seconds: number | null;
}

const toProxyRecord = (row: ProxyRow): ProxyRecord => ({
  id: row.id,
  name: row.name,
  url: row.url,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  dialTimeoutSeconds: row.dial_timeout_seconds,
});

export const proxyDialBackoffMaxShift = (policy: ProxyDialBackoffPolicy): number =>
  Math.ceil(Math.log2(policy.maxDelaySeconds / policy.initialDelaySeconds));

class SqlProxyBackoffRepo implements ProxyBackoffRepo {
  constructor(private db: SqlDatabase) {}

  async recordDialFailure(
    proxyId: string,
    upstreamId: string,
    errorMessage: string,
    policy: ProxyDialBackoffPolicy,
  ): Promise<void> {
    const maxShift = proxyDialBackoffMaxShift(policy);
    const now = Math.floor(Date.now() / 1000);
    // SQLite reads RHS column references at the start of the UPDATE, before
    // the increment is applied. So `1 << min(fail_count, maxShift)` resolves
    // against the pre-increment value, yielding `initialDelaySeconds * 2^(n-1)`
    // capped at `maxDelaySeconds` when this call records the n-th consecutive
    // failure. Clamping the shift prevents SQLite 64-bit signed shift overflow
    // (`1 << 63` wraps negative and `1 << 64` becomes `0`, defeating `min`)
    // when a broken proxy accumulates many consecutive failures.
    await this.db
      .prepare(
        `INSERT INTO proxy_upstream_backoffs
           (proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at)
         VALUES (?, ?, 1, ? + ?, ?, ?)
         ON CONFLICT (proxy_id, upstream_id) DO UPDATE SET
           fail_count = fail_count + 1,
           expires_at = ? + min(? * (1 << min(fail_count, ?)), ?),
           last_error = excluded.last_error,
           last_error_at = excluded.last_error_at`,
      )
      .bind(
        proxyId,
        upstreamId,
        now,
        policy.initialDelaySeconds,
        errorMessage,
        now,
        now,
        policy.initialDelaySeconds,
        maxShift,
        policy.maxDelaySeconds,
      )
      .run();
  }

  async recordDialSuccess(proxyId: string, upstreamId: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM proxy_upstream_backoffs WHERE proxy_id = ? AND upstream_id = ?')
      .bind(proxyId, upstreamId)
      .run();
  }

  async listForUpstream(upstreamId: string): Promise<BackoffRow[]> {
    const { results } = await this.db
      .prepare('SELECT proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at FROM proxy_upstream_backoffs WHERE upstream_id = ?')
      .bind(upstreamId)
      .all<BackoffRowDb>();
    return results.map(toBackoffRow);
  }

  async listForProxy(proxyId: string): Promise<BackoffRow[]> {
    const { results } = await this.db
      .prepare('SELECT proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at FROM proxy_upstream_backoffs WHERE proxy_id = ?')
      .bind(proxyId)
      .all<BackoffRowDb>();
    return results.map(toBackoffRow);
  }

  async listAll(): Promise<BackoffRow[]> {
    const { results } = await this.db
      .prepare('SELECT proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at FROM proxy_upstream_backoffs')
      .all<BackoffRowDb>();
    return results.map(toBackoffRow);
  }

  async resetForProxy(proxyId: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM proxy_upstream_backoffs WHERE proxy_id = ?')
      .bind(proxyId)
      .run();
  }

  async reset(proxyId: string, upstreamId: string): Promise<void> {
    await this.db
      .prepare('DELETE FROM proxy_upstream_backoffs WHERE proxy_id = ? AND upstream_id = ?')
      .bind(proxyId, upstreamId)
      .run();
  }
}

interface BackoffRowDb {
  proxy_id: string;
  upstream_id: string;
  fail_count: number;
  expires_at: number;
  last_error: string | null;
  last_error_at: number | null;
}

const toBackoffRow = (row: BackoffRowDb): BackoffRow => ({
  proxyId: row.proxy_id,
  upstreamId: row.upstream_id,
  failCount: row.fail_count,
  expiresAt: row.expires_at,
  lastError: row.last_error,
  lastErrorAt: row.last_error_at,
});

interface ModelAliasRow {
  id: string;
  name: string;
  kind: string;
  selection: string;
  display_name: string | null;
  visible_in_models_list: number;
  targets: string;
  announced_metadata_json: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

const MODEL_ALIAS_COLUMNS = 'id, name, kind, selection, display_name, visible_in_models_list, targets, announced_metadata_json, sort_order, created_at, updated_at';

const toModelAliasRecord = (row: ModelAliasRow): ModelAliasRecord => ({
  id: row.id,
  name: row.name,
  kind: parseModelKind(row.kind, `model_aliases.kind for ${row.name}`),
  selection: row.selection as AliasSelection,
  displayName: row.display_name,
  visibleInModelsList: row.visible_in_models_list !== 0,
  targets: decodeAliasTargets(row.targets, row.id),
  announcedMetadata: row.announced_metadata_json === null ? null : decodeAnnouncedMetadata(row.announced_metadata_json, row.id),
  sortOrder: row.sort_order,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const announcedMetadataBind = (value: AnnouncedMetadata | null): string | null =>
  value === null ? null : encodeAnnouncedMetadata(value);

class SqlModelAliasesRepo implements ModelAliasesRepo {
  constructor(private db: SqlDatabase) {}

  async list(): Promise<ModelAliasRecord[]> {
    const { results } = await this.db
      .prepare(`SELECT ${MODEL_ALIAS_COLUMNS} FROM model_aliases ORDER BY sort_order, created_at`)
      .all<ModelAliasRow>();
    return results.map(toModelAliasRecord);
  }

  async getByName(name: string): Promise<ModelAliasRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${MODEL_ALIAS_COLUMNS} FROM model_aliases WHERE name = ?`)
      .bind(name)
      .first<ModelAliasRow>();
    return row ? toModelAliasRecord(row) : null;
  }

  async getById(id: string): Promise<ModelAliasRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${MODEL_ALIAS_COLUMNS} FROM model_aliases WHERE id = ?`)
      .bind(id)
      .first<ModelAliasRow>();
    return row ? toModelAliasRecord(row) : null;
  }

  async insert(record: ModelAliasRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO model_aliases (${MODEL_ALIAS_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        record.id,
        record.name,
        record.kind,
        record.selection,
        record.displayName,
        record.visibleInModelsList ? 1 : 0,
        encodeAliasTargets(record.targets),
        announcedMetadataBind(record.announcedMetadata),
        record.sortOrder,
        record.createdAt,
        record.updatedAt,
      )
      .run();
  }

  async update(record: ModelAliasRecord): Promise<void> {
    const result = await this.db
      .prepare(
        `UPDATE model_aliases SET
           name = ?,
           kind = ?,
           selection = ?,
           display_name = ?,
           visible_in_models_list = ?,
           targets = ?,
           announced_metadata_json = ?,
           sort_order = ?,
           created_at = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        record.name,
        record.kind,
        record.selection,
        record.displayName,
        record.visibleInModelsList ? 1 : 0,
        encodeAliasTargets(record.targets),
        announcedMetadataBind(record.announcedMetadata),
        record.sortOrder,
        record.createdAt,
        record.updatedAt,
        record.id,
      )
      .run();
    if ((result.meta.changes ?? 0) === 0) throw new Error(`alias ${record.id} not found`);
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.db
      .prepare('DELETE FROM model_aliases WHERE id = ?')
      .bind(id)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM model_aliases').run();
  }
}

interface AgentSetupRow {
  token: string;
  user_id: number;
  configuration_json: string;
  configuration_revision: number;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

const AGENT_SETUP_COLUMNS = 'token, user_id, configuration_json, configuration_revision, expires_at, created_at, updated_at';
const AGENT_SETUP_LATEST_ORDER = 'updated_at DESC, created_at DESC, token DESC';

const toAgentSetupRecord = (row: AgentSetupRow): AgentSetupRecord => ({
  token: row.token,
  userId: row.user_id,
  configurationJson: row.configuration_json,
  configurationRevision: row.configuration_revision,
  expiresAt: row.expires_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

// The token PK's SQLite/D1 uniqueness message. Matching it lets the route retry
// with a fresh token; any unrelated failure propagates untouched.
const TOKEN_COLLISION_MESSAGE = /UNIQUE constraint failed: agent_setup\.token/i;

class SqlAgentSetupRepo implements AgentSetupRepository {
  constructor(private db: SqlDatabase) {}

  async findByToken(token: string): Promise<AgentSetupRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${AGENT_SETUP_COLUMNS} FROM agent_setup WHERE token = ?`)
      .bind(token)
      .first<AgentSetupRow>();
    return row ? toAgentSetupRecord(row) : null;
  }

  async latestByUserId(userId: number): Promise<AgentSetupRecord | null> {
    const row = await this.db
      .prepare(`SELECT ${AGENT_SETUP_COLUMNS} FROM agent_setup WHERE user_id = ? ORDER BY ${AGENT_SETUP_LATEST_ORDER} LIMIT 1`)
      .bind(userId)
      .first<AgentSetupRow>();
    return row ? toAgentSetupRecord(row) : null;
  }

  async insertForUser(input: {
    userId: number;
    token: string;
    configurationJson: string;
    now: number;
    expiresAt: number;
  }): Promise<AgentSetupRecord> {
    // A token PK collision is surfaced as a typed error so acquisition can retry.
    try {
      const row = await this.db
        .prepare(
          `INSERT INTO agent_setup (${AGENT_SETUP_COLUMNS})
           VALUES (?, ?, ?, 1, ?, ?, ?)
           RETURNING ${AGENT_SETUP_COLUMNS}`,
        )
        .bind(input.token, input.userId, input.configurationJson, input.expiresAt, input.now, input.now)
        .first<AgentSetupRow>();
      if (!row) throw new Error('insertForUser: insert returned no rows');
      return toAgentSetupRecord(row);
    } catch (error) {
      if (error instanceof Error && TOKEN_COLLISION_MESSAGE.test(error.message)) throw new AgentSetupTokenCollisionError();
      throw error;
    }
  }

  async updateConfiguration(input: {
    userId: number;
    token: string;
    expectedRevision: number;
    configurationJson: string;
    now: number;
    expiresAt: number;
  }): Promise<AgentSetupMutation> {
    // Single-statement CAS on (user_id, token, revision). The token never
    // changes; a stale revision fails the WHERE so nothing is written.
    const row = await this.db
      .prepare(
        `UPDATE agent_setup SET
           configuration_json = ?,
           configuration_revision = configuration_revision + 1,
           expires_at = ?,
           updated_at = ?
         WHERE user_id = ? AND token = ? AND configuration_revision = ?
         RETURNING ${AGENT_SETUP_COLUMNS}`,
      )
      .bind(input.configurationJson, input.expiresAt, input.now, input.userId, input.token, input.expectedRevision)
      .first<AgentSetupRow>();
    if (row) return { status: 'ok', record: toAgentSetupRecord(row) };
    // The CAS matched nothing; read the live row to classify the rejection: a
    // missing (or foreign) token is terminal, otherwise the revision was stale.
    const current = await this.findByToken(input.token);
    if (!current || current.userId !== input.userId) return { status: 'missing' };
    return { status: 'revision-conflict', record: current };
  }

  async renewLease(input: {
    userId: number;
    token: string;
    expiresAt: number;
  }): Promise<AgentSetupRenewal> {
    // Expiry-only: updated_at and the revision are left untouched so a heartbeat
    // neither reorders the restore selection nor collides with an edit.
    const row = await this.db
      .prepare(
        `UPDATE agent_setup SET expires_at = ?
         WHERE user_id = ? AND token = ?
         RETURNING ${AGENT_SETUP_COLUMNS}`,
      )
      .bind(input.expiresAt, input.userId, input.token)
      .first<AgentSetupRow>();
    return row ? { status: 'ok', record: toAgentSetupRecord(row) } : { status: 'missing' };
  }
}

export class SqlRepo implements Repo {
  upstreamMetrics: SqlUpstreamMetricsRepo;
  userQuotas: SqlUserQuotasRepo;
  users: UsersRepo;
  externalIdentities: ExternalIdentitiesRepo;
  passkeys: PasskeysRepo;
  passkeyChallenges: PasskeyChallengesRepo;
  userPreferences: UserPreferencesRepo;
  groups: GroupsRepo;
  accessRecords: AccessRecordsRepo;
  sessions: SessionsRepo;
  apiKeys: ApiKeyRepo;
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

  async readUserDirectory(): Promise<UserDirectory> {
    // One SQLite statement gives users, groups and membership the same read
    // snapshot, including when another request creates or deletes a group.
    const { results } = await this.db.prepare(`
      SELECT 'user' AS kind, id, json_object(
        'id', id, 'username', username, 'email', email, 'password_hash', password_hash,
        'is_admin', is_admin,
        'created_at', created_at, 'deleted_at', deleted_at
      ) AS record FROM users WHERE deleted_at IS NULL
      UNION ALL
      SELECT 'group' AS kind, id, json_object(
        'id', id, 'name', name, 'hue', hue, 'created_at', created_at, 'deleted_at', deleted_at
      ) AS record FROM groups WHERE deleted_at IS NULL
      UNION ALL
      SELECT 'memberships' AS kind, 0 AS id, json_group_array(json_object(
        'groupId', group_id, 'userId', user_id, 'createdAt', created_at
      )) AS record FROM (
        SELECT group_members.group_id, group_members.user_id, group_members.created_at
        FROM group_members
        JOIN groups ON groups.id = group_members.group_id
        JOIN users ON users.id = group_members.user_id
        WHERE groups.deleted_at IS NULL AND users.deleted_at IS NULL
        ORDER BY group_members.group_id, group_members.user_id
      )
      ORDER BY kind, id
    `).all<{ kind: 'user' | 'group' | 'memberships'; record: string }>();
    const users: User[] = [];
    const groups: Group[] = [];
    const memberships: GroupMembership[] = [];
    for (const row of results) {
      if (row.kind === 'user') users.push(toUser(JSON.parse(row.record) as UserRow));
      else if (row.kind === 'group') {
        groups.push(toGroup(JSON.parse(row.record) as GroupRow));
      } else memberships.push(...JSON.parse(row.record) as GroupMembership[]);
    }
    return { users, groups, memberships };
  }

  async restoreUsers({ mode, users, externalIdentities, passkeys }: UsersRestoreInput): Promise<void> {
    if (!this.db.batch) throw new Error('restoreUsers requires atomic SQL batch support');
    await this.db.batch([
      ...(mode === 'replace'
        ? ['passkey_challenges', 'passkeys', 'sessions', 'external_identities', 'users'].map(table => this.db.prepare(`DELETE FROM ${table}`))
        : []),
      ...users.map(user => saveUserStatement(this.db, user)),
      ...externalIdentities.map(identity => restoreExternalIdentityStatement(this.db, identity)),
      ...passkeys.map(passkey => restorePasskeyStatement(this.db, passkey)),
    ]);
  }

  constructor(private readonly db: SqlDatabase, fileStore?: FileStore) {
    this.upstreamMetrics = new SqlUpstreamMetricsRepo(db);
    this.userQuotas = new SqlUserQuotasRepo(db);
    this.users = new SqlUsersRepo(db);
    this.externalIdentities = new SqlExternalIdentitiesRepo(db);
    this.passkeys = new SqlPasskeysRepo(db);
    this.passkeyChallenges = new SqlPasskeyChallengesRepo(db);
    this.userPreferences = new SqlUserPreferencesRepo(db);
    this.groups = new SqlGroupsRepo(db);
    this.accessRecords = new SqlAccessRecordsRepo(db);
    this.sessions = new SqlSessionsRepo(db);
    this.apiKeys = new SqlApiKeyRepo(db);
    this.usage = new SqlUsageRepo(db);
    this.webSearchUsage = new SqlWebSearchUsageRepo(db);
    this.performance = new SqlPerformanceRepo(db);
    this.siteSettings = new SqlSiteSettingsRepo(db);
    this.singleSignOn = new SqlSingleSignOnRepo(db);
    this.clientSettings = new SqlClientSettingsRepo(db);
    this.webSearchConfig = new SqlWebSearchConfigRepo(db);
    this.upstreams = new SqlUpstreamRepo(db);
    this.upstreamModels = new SqlUpstreamModelsRepo(db);
    this.proxies = new SqlProxyRepo(db);
    this.proxyBackoffs = new SqlProxyBackoffRepo(db);
    this.modelAliases = new SqlModelAliasesRepo(db);
    this.openaiResponsesItems = new SqlOpenAIResponsesItemsRepo(db, fileStore);
    this.openaiResponsesSnapshots = new SqlOpenAIResponsesSnapshotsRepo(db);
    this.upstreamResponsesState = new SqlUpstreamResponsesStateRepo(db);
    this.spilledFiles = new SqlSpilledFilesRepo(db);
    this.expirationSweeps = new SqlExpirationSweepsRepo(db);
    this.scheduledMaintenance = new SqlScheduledMaintenanceRepo(db);
    this.agentSetup = new SqlAgentSetupRepo(db);
    this.plugins = new SqlPluginsRepo(db);
  }
}
