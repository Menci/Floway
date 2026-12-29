import { parseStoredJson } from './stored-json.ts';
import type {
  Passkey,
  PasskeyChallenge,
  PasskeyChallengeKind,
  PasskeyChallengesRepo,
  PasskeysRepo,
} from './types.ts';
import { PASSKEY_DEVICE_TYPES, type PasskeyDeviceType } from '@floway-dev/gateway-contracts';
import type { SqlDatabase, SqlPreparedStatement, SqlResult } from '@floway-dev/platform';

interface PasskeyRow {
  id: string;
  user_id: number;
  name: string;
  public_key: string;
  counter: number;
  device_type: string;
  backed_up: number;
  transports_json: string;
  aaguid: string;
  created_at: string;
  last_used_at: string | null;
}

interface PasskeyChallengeRow {
  id: string;
  kind: string;
  user_id: number | null;
  challenge: string;
  rp_id: string;
  origin: string;
  expires_at: string;
  created_at: string;
}

const PASSKEY_COLUMNS = 'id, user_id, name, public_key, counter, device_type, backed_up, transports_json, aaguid, created_at, last_used_at';
const PASSKEY_CHALLENGE_COLUMNS = 'id, kind, user_id, challenge, rp_id, origin, expires_at, created_at';
const VALID_DEVICE_TYPES = new Set<string>(PASSKEY_DEVICE_TYPES);

const requireChanges = (result: SqlResult, label: string): number => {
  if (result.meta.changes === undefined) {
    throw new Error(`SQLite driver omitted meta.changes for ${label}`);
  }
  return result.meta.changes;
};

const parseTransports = (raw: string, id: string): string[] => {
  const parsed = parseStoredJson<unknown>(raw, `passkeys.transports_json is malformed for ${id}`);
  if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) {
    throw new Error(`passkeys.transports_json must be a JSON array of strings for ${id}`);
  }
  return parsed;
};

const parseDeviceType = (raw: string, id: string): PasskeyDeviceType => {
  if (!VALID_DEVICE_TYPES.has(raw)) {
    throw new Error(`passkeys.device_type is invalid for ${id}: ${raw}`);
  }
  return raw as PasskeyDeviceType;
};

const toPasskey = (row: PasskeyRow): Passkey => ({
  id: row.id,
  userId: row.user_id,
  name: row.name,
  publicKey: row.public_key,
  counter: row.counter,
  deviceType: parseDeviceType(row.device_type, row.id),
  backedUp: row.backed_up === 1,
  transports: parseTransports(row.transports_json, row.id),
  aaguid: row.aaguid,
  createdAt: row.created_at,
  lastUsedAt: row.last_used_at,
});

const toChallenge = (row: PasskeyChallengeRow): PasskeyChallenge => ({
  id: row.id,
  kind: row.kind as PasskeyChallengeKind,
  userId: row.user_id,
  challenge: row.challenge,
  rpId: row.rp_id,
  origin: row.origin,
  expiresAt: row.expires_at,
  createdAt: row.created_at,
});

// A credential is never re-pointed to another user during merge restore:
// resolving user_id to NULL on a conflicting credential id aborts the batch.
export const restorePasskeyStatement = (db: SqlDatabase, passkey: Passkey): SqlPreparedStatement =>
  db.prepare(
    `INSERT INTO passkeys (${PASSKEY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       user_id = CASE WHEN user_id = excluded.user_id THEN user_id END,
       name = excluded.name,
       public_key = excluded.public_key,
       counter = excluded.counter,
       device_type = excluded.device_type,
       backed_up = excluded.backed_up,
       transports_json = excluded.transports_json,
       aaguid = excluded.aaguid,
       created_at = excluded.created_at,
       last_used_at = excluded.last_used_at`,
  ).bind(
    passkey.id,
    passkey.userId,
    passkey.name,
    passkey.publicKey,
    passkey.counter,
    passkey.deviceType,
    passkey.backedUp ? 1 : 0,
    JSON.stringify(passkey.transports),
    passkey.aaguid,
    passkey.createdAt,
    passkey.lastUsedAt,
  );

export class SqlPasskeysRepo implements PasskeysRepo {
  constructor(private readonly db: SqlDatabase) {}

  async listAll(): Promise<Passkey[]> {
    const { results } = await this.db
      .prepare(`SELECT ${PASSKEY_COLUMNS} FROM passkeys ORDER BY user_id, created_at, id`)
      .all<PasskeyRow>();
    return results.map(toPasskey);
  }

  async listByUserId(userId: number): Promise<Passkey[]> {
    const { results } = await this.db
      .prepare(`SELECT ${PASSKEY_COLUMNS} FROM passkeys WHERE user_id = ? ORDER BY created_at, id`)
      .bind(userId)
      .all<PasskeyRow>();
    return results.map(toPasskey);
  }

  async countByUserIds(userIds: readonly number[]): Promise<Map<number, number>> {
    const counts = new Map<number, number>(userIds.map(id => [id, 0]));
    if (userIds.length === 0) return counts;
    const { results } = await this.db
      .prepare(
        `SELECT user_id, COUNT(*) AS count
         FROM passkeys
         WHERE user_id IN (SELECT value FROM json_each(?))
         GROUP BY user_id`,
      )
      .bind(JSON.stringify([...new Set(userIds)]))
      .all<{ user_id: number; count: number }>();
    for (const row of results) counts.set(row.user_id, row.count);
    return counts;
  }

  async getById(id: string): Promise<Passkey | null> {
    const row = await this.db
      .prepare(`SELECT ${PASSKEY_COLUMNS} FROM passkeys WHERE id = ?`)
      .bind(id)
      .first<PasskeyRow>();
    return row ? toPasskey(row) : null;
  }

  async insert(passkey: Passkey): Promise<void> {
    await this.db
      .prepare(`INSERT INTO passkeys (${PASSKEY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        passkey.id,
        passkey.userId,
        passkey.name,
        passkey.publicKey,
        passkey.counter,
        passkey.deviceType,
        passkey.backedUp ? 1 : 0,
        JSON.stringify(passkey.transports),
        passkey.aaguid,
        passkey.createdAt,
        passkey.lastUsedAt,
      )
      .run();
  }

  async rename(id: string, userId: number, name: string): Promise<Passkey | null> {
    const row = await this.db
      .prepare(`UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ? RETURNING ${PASSKEY_COLUMNS}`)
      .bind(name, id, userId)
      .first<PasskeyRow>();
    return row ? toPasskey(row) : null;
  }

  async recordUse(id: string, counter: number, backedUp: boolean, lastUsedAt: string): Promise<void> {
    await this.db
      .prepare('UPDATE passkeys SET counter = ?, backed_up = ?, last_used_at = ? WHERE id = ?')
      .bind(counter, backedUp ? 1 : 0, lastUsedAt, id)
      .run();
  }

  async deleteByIdForUser(id: string, userId: number): Promise<boolean> {
    const result = await this.db
      .prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?')
      .bind(id, userId)
      .run();
    return requireChanges(result, 'passkeys.deleteByIdForUser') > 0;
  }

  async deleteByUserId(userId: number): Promise<number> {
    const result = await this.db
      .prepare('DELETE FROM passkeys WHERE user_id = ?')
      .bind(userId)
      .run();
    return requireChanges(result, 'passkeys.deleteByUserId');
  }
}

export class SqlPasskeyChallengesRepo implements PasskeyChallengesRepo {
  constructor(private readonly db: SqlDatabase) {}

  async create(record: PasskeyChallenge): Promise<void> {
    await this.db
      .prepare(`INSERT INTO passkey_challenges (${PASSKEY_CHALLENGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(
        record.id,
        record.kind,
        record.userId,
        record.challenge,
        record.rpId,
        record.origin,
        record.expiresAt,
        record.createdAt,
      )
      .run();
  }

  async take(id: string, kind: PasskeyChallengeKind, now: string): Promise<PasskeyChallenge | null> {
    const row = await this.db
      .prepare(`DELETE FROM passkey_challenges WHERE id = ? AND kind = ? RETURNING ${PASSKEY_CHALLENGE_COLUMNS}`)
      .bind(id, kind)
      .first<PasskeyChallengeRow>();
    if (!row || row.expires_at <= now) return null;
    return toChallenge(row);
  }

  async deleteByUserId(userId: number): Promise<number> {
    const result = await this.db
      .prepare('DELETE FROM passkey_challenges WHERE user_id = ?')
      .bind(userId)
      .run();
    return requireChanges(result, 'passkeyChallenges.deleteByUserId');
  }

  async deleteExpired(now: string): Promise<number> {
    const result = await this.db
      .prepare('DELETE FROM passkey_challenges WHERE expires_at <= ?')
      .bind(now)
      .run();
    return requireChanges(result, 'passkeyChallenges.deleteExpired');
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM passkey_challenges').run();
  }
}
