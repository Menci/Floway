import { parseStoredJson } from './stored-json.ts';
import type {
  ExternalIdentitiesRepo,
  ExternalIdentity,
  ExternalUserProvision,
  ExternalUserProvisionResult,
  RemovedExternalUser,
} from './types.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import type { SqlDatabase, SqlPreparedStatement, SqlResult } from '@floway-dev/platform';

interface ExternalIdentityRow {
  issuer: string;
  subject: string;
  user_id: number;
  provider_username: string;
  id_token_claims_json: string;
  created_at: string;
}

const EXTERNAL_IDENTITY_COLUMNS = 'issuer, subject, user_id, provider_username, id_token_claims_json, created_at';

const parseIdTokenClaims = (raw: string, issuer: string, subject: string): Record<string, unknown> => {
  const parsed = parseStoredJson<unknown>(raw, `id_token_claims_json is malformed for (${issuer}, ${subject})`);
  if (!isJsonObject(parsed)) {
    throw new Error(`id_token_claims_json must be a JSON object for (${issuer}, ${subject})`);
  }
  return parsed;
};

const isConstraintError = (error: unknown): error is Error =>
  error instanceof Error && /\bconstraint failed\b/i.test(error.message);

const requireChanges = (result: SqlResult, label: string): number => {
  if (result.meta.changes === undefined) {
    throw new Error(`SQLite driver omitted meta.changes for ${label}`);
  }
  return result.meta.changes;
};

const toExternalIdentity = (row: ExternalIdentityRow): ExternalIdentity => ({
  issuer: row.issuer,
  subject: row.subject,
  userId: row.user_id,
  providerUsername: row.provider_username,
  idTokenClaims: parseIdTokenClaims(row.id_token_claims_json, row.issuer, row.subject),
  createdAt: row.created_at,
});

// A binding is never re-pointed. Restoring an identity that already belongs to
// another user resolves user_id to NULL, and restoring a second identity for one
// user breaks UNIQUE (user_id); either aborts the batch this runs in.
export const restoreExternalIdentityStatement = (db: SqlDatabase, identity: ExternalIdentity): SqlPreparedStatement =>
  db.prepare(
    `INSERT INTO external_identities (${EXTERNAL_IDENTITY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (issuer, subject) DO UPDATE SET
       user_id = CASE WHEN user_id = excluded.user_id THEN user_id END,
       provider_username = excluded.provider_username,
       id_token_claims_json = excluded.id_token_claims_json`,
  ).bind(
    identity.issuer,
    identity.subject,
    identity.userId,
    identity.providerUsername,
    JSON.stringify(identity.idTokenClaims),
    identity.createdAt,
  );

export class SqlExternalIdentitiesRepo implements ExternalIdentitiesRepo {
  constructor(private readonly db: SqlDatabase) {}

  async listAll(): Promise<ExternalIdentity[]> {
    const { results } = await this.db
      .prepare(`SELECT ${EXTERNAL_IDENTITY_COLUMNS} FROM external_identities ORDER BY user_id`)
      .all<ExternalIdentityRow>();
    return results.map(toExternalIdentity);
  }

  async listRemovedUsers(): Promise<RemovedExternalUser[]> {
    const { results } = await this.db
      .prepare(
        `SELECT users.id, users.username, users.email, provider_username AS providerUsername, users.deleted_at AS deletedAt
         FROM external_identities JOIN users ON users.id = external_identities.user_id
         WHERE users.deleted_at IS NOT NULL ORDER BY users.id`,
      )
      .all<RemovedExternalUser>();
    return results;
  }

  async find(issuer: string, subject: string): Promise<ExternalIdentity | null> {
    const row = await this.db
      .prepare(`SELECT ${EXTERNAL_IDENTITY_COLUMNS} FROM external_identities WHERE issuer = ? AND subject = ?`)
      .bind(issuer, subject)
      .first<ExternalIdentityRow>();
    return row ? toExternalIdentity(row) : null;
  }

  async getByUserId(userId: number): Promise<ExternalIdentity | null> {
    const row = await this.db
      .prepare(`SELECT ${EXTERNAL_IDENTITY_COLUMNS} FROM external_identities WHERE user_id = ?`)
      .bind(userId)
      .first<ExternalIdentityRow>();
    return row ? toExternalIdentity(row) : null;
  }

  async updateSnapshot(issuer: string, subject: string, providerUsername: string, idTokenClaims: Record<string, unknown>): Promise<void> {
    await this.db
      .prepare('UPDATE external_identities SET provider_username = ?, id_token_claims_json = ? WHERE issuer = ? AND subject = ?')
      .bind(providerUsername, JSON.stringify(idTokenClaims), issuer, subject)
      .run();
  }

  async provisionUser(input: ExternalUserProvision): Promise<ExternalUserProvisionResult> {
    if (!this.db.batch) throw new Error('externalIdentities.provisionUser requires atomic SQL batch support');
    const { issuer, subject, providerUsername, idTokenClaims, username, email, defaultKey, groupIds, createdAt } = input;
    // Every statement after the first resolves the new user through a value the
    // batch itself wrote, and each precondition is a constraint, so a losing
    // race or a missing group aborts the whole batch instead of leaving a
    // partial account behind.
    try {
      await this.db.batch([
        this.db.prepare(
          `INSERT INTO users (id, username, email, password_hash, is_admin, created_at, deleted_at)
           SELECT COALESCE(MAX(id), 0) + 1, ?, ?, NULL, 0, ?, NULL FROM users`,
        ).bind(username, email, createdAt),
        this.db.prepare(
          `INSERT INTO external_identities (${EXTERNAL_IDENTITY_COLUMNS})
           SELECT ?, ?, id, ?, ?, ? FROM users WHERE username = ? AND deleted_at IS NULL`,
        ).bind(issuer, subject, providerUsername, JSON.stringify(idTokenClaims), createdAt, username),
        this.db.prepare(
          `INSERT INTO api_keys (id, user_id, name, key, server_secret, created_at, enabled)
           SELECT ?, user_id, ?, ?, ?, ?, 1 FROM external_identities WHERE issuer = ? AND subject = ?`,
        ).bind(defaultKey.id, defaultKey.name, defaultKey.key, defaultKey.serverSecret, createdAt, issuer, subject),
        // A missing or deleted group yields NULL, which group_id rejects.
        ...groupIds.map(groupId =>
          this.db.prepare(
            `INSERT INTO group_members (group_id, user_id, created_at)
             SELECT (SELECT id FROM groups WHERE id = ? AND deleted_at IS NULL), user_id, ?
             FROM external_identities WHERE issuer = ? AND subject = ?`,
          ).bind(groupId, createdAt, issuer, subject)),
      ]);
    } catch (error) {
      if (!isConstraintError(error)) throw error;
      const { message } = error;
      if (/external_identities\.issuer,\s*external_identities\.subject/i.test(message)) {
        return 'identity-exists';
      }
      if (/group_members\.group_id/i.test(message)) {
        return 'group-missing';
      }
      if (/idx_users_(?:username|email)_active|users\.(?:username|email)/i.test(message)) {
        if (await this.db.prepare('SELECT 1 FROM external_identities WHERE issuer = ? AND subject = ?').bind(issuer, subject).first()) {
          return 'identity-exists';
        }
        for (const groupId of groupIds) {
          const group = await this.db.prepare('SELECT id FROM groups WHERE id = ? AND deleted_at IS NULL').bind(groupId).first();
          if (!group) return 'group-missing';
        }
        return /email/i.test(message) ? 'email-taken' : 'username-taken';
      }
      throw error;
    }
    return 'created';
  }

  async releaseRemoved(userId: number): Promise<boolean> {
    const result = await this.db
      .prepare(
        `DELETE FROM external_identities
         WHERE user_id = ? AND NOT EXISTS (SELECT 1 FROM users WHERE id = user_id AND deleted_at IS NULL)`,
      )
      .bind(userId)
      .run();
    return requireChanges(result, 'externalIdentities.releaseRemoved') > 0;
  }
}
