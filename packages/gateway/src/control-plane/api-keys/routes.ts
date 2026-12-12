import { notifyDisabledBestEffort } from '../../dump/registry.ts';
import { type AuthedContext, userFromContext } from '../../middleware/auth.ts';
import { type CtxWithJson } from '../../middleware/zod-validator.ts';
import { getRepo } from '../../repo/index.ts';
import type { ApiKey } from '../../repo/types.ts';
import { CUSTOM_API_KEY_MAX_LENGTH, generateApiKeyToken, type KeySource } from '../../shared/api-key-tokens.ts';
import { generateServerSecret } from '../../shared/server-secret.ts';
import type { createKeyBody, rotateKeyBody, updateKeyBody } from '../schemas.ts';
import { ownedKeyForUser } from '../shared/owned-key.ts';
import { loadKnownUpstreamIds, pruneUnknownUpstreamIds, unknownUpstreamIdsError } from '../shared/upstream-ids.ts';
import type { ClientSettingsOverrides } from '@floway-dev/protocols/common';

const GENERATED_KEY_RETRIES = 5;

type KeyWriteError = {
  ok: false;
  status: 400 | 409 | 500;
  error: string;
};

type KeyWriteResult = { ok: true; key: ApiKey } | KeyWriteError;

const keyWriteError = (status: KeyWriteError['status'], error: string): KeyWriteError => ({ ok: false, status, error });

const apiKeyToJson = (
  key: ApiKey,
  knownUpstreamIds: ReadonlySet<string>,
  clientSettings: ClientSettingsOverrides,
) => ({
  id: key.id,
  name: key.name,
  key: key.key,
  enabled: key.enabled,
  created_at: key.createdAt,
  last_used_at: key.lastUsedAt ?? null,
  upstream_ids: pruneUnknownUpstreamIds(key.upstreamIds, knownUpstreamIds),
  dump_retention_seconds: key.dumpRetentionSeconds,
  client_settings: clientSettings,
});

const normalizeCustomKey = (value: unknown): { ok: true; key: string } | KeyWriteError => {
  if (typeof value !== 'string') {
    return keyWriteError(400, 'custom_key is required when key_source is custom');
  }
  const trimmed = value.trim();
  if (!trimmed) return keyWriteError(400, 'custom_key is required when key_source is custom');
  if (trimmed.length > CUSTOM_API_KEY_MAX_LENGTH) {
    return keyWriteError(400, `custom_key must be at most ${CUSTOM_API_KEY_MAX_LENGTH} characters`);
  }
  return { ok: true, key: trimmed };
};

const duplicateKeyError = (): KeyWriteError => keyWriteError(409, 'An API key with that raw key already exists.');

const isRawKeyUniqueConstraint = (error: unknown): boolean =>
  /UNIQUE constraint failed: api_keys\.key(?:\b|$)/i.test(error instanceof Error ? error.message : String(error));

const findAnyByRawKey = async (rawKey: string): Promise<ApiKey | null> =>
  (await getRepo().apiKeys.listIncludingDeleted()).find(key => key.key === rawKey) ?? null;

const saveGeneratedKey = async (template: Omit<ApiKey, 'key'>): Promise<KeyWriteResult> => {
  for (let i = 0; i < GENERATED_KEY_RETRIES; i++) {
    const key: ApiKey = { ...template, key: generateApiKeyToken() };
    if (await findAnyByRawKey(key.key)) continue;
    try {
      await getRepo().apiKeys.save(key);
      return { ok: true, key };
    } catch (error) {
      if (isRawKeyUniqueConstraint(error)) continue;
      throw error;
    }
  }
  return keyWriteError(500, 'Could not allocate a unique API key; retry the request.');
};

const saveCustomKey = async (template: Omit<ApiKey, 'key'>, rawKey: string): Promise<KeyWriteResult> => {
  const existing = await findAnyByRawKey(rawKey);
  if (existing && existing.id !== template.id) return duplicateKeyError();
  const key: ApiKey = { ...template, key: rawKey };
  try {
    await getRepo().apiKeys.save(key);
    return { ok: true, key };
  } catch (error) {
    if (isRawKeyUniqueConstraint(error)) return duplicateKeyError();
    throw error;
  }
};

// Reject custom_key on a non-custom source so a caller cannot smuggle a
// bring-your-own key past the picker they explicitly opted out of.
const writeKeyForRequest = async (
  template: Omit<ApiKey, 'key'>,
  body: { key_source?: KeySource; custom_key?: string },
): Promise<KeyWriteResult> => {
  const source = body.key_source ?? 'generate';
  if (source !== 'custom' && body.custom_key !== undefined) {
    return keyWriteError(400, 'custom_key is only valid when key_source is custom');
  }
  if (source === 'custom') {
    const customKey = normalizeCustomKey(body.custom_key);
    if (!customKey.ok) return customKey;
    return await saveCustomKey(template, customKey.key);
  }
  return await saveGeneratedKey(template);
};

export const listKeys = async (c: AuthedContext) => {
  const userId = userFromContext(c).id;
  const repo = getRepo();
  const [keys, knownUpstreamIds] = await Promise.all([repo.apiKeys.listByUserId(userId), loadKnownUpstreamIds()]);
  const settingsByKey = await repo.clientSettings.listByScope('key', keys.map(key => key.id));
  return c.json(keys.map(key => apiKeyToJson(key, knownUpstreamIds, settingsByKey.get(key.id) ?? {})));
};

export const createKey = async (c: CtxWithJson<typeof createKeyBody>) => {
  const userId = userFromContext(c).id;
  const body = c.req.valid('json');

  const knownUpstreamIds = await loadKnownUpstreamIds();
  const upstreamErr = unknownUpstreamIdsError(body.upstream_ids ?? null, knownUpstreamIds);
  if (upstreamErr) return c.json({ error: upstreamErr }, 400);

  const template = {
    id: crypto.randomUUID(),
    userId,
    name: body.name,
    serverSecret: generateServerSecret(),
    createdAt: new Date().toISOString(),
    enabled: body.enabled ?? true,
    upstreamIds: body.upstream_ids ?? null,
    deletedAt: null,
    dumpRetentionSeconds: body.dump_retention_seconds ?? null,
  } satisfies Omit<ApiKey, 'key'>;

  const result = await writeKeyForRequest(template, body);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  const clientSettings = body.client_settings ?? {};
  if (body.client_settings !== undefined) {
    await getRepo().clientSettings.save('key', result.key.id, clientSettings);
  }
  return c.json(apiKeyToJson(result.key, knownUpstreamIds, clientSettings), 201);
};

export const deleteKey = async (c: AuthedContext) => {
  const id = c.req.param('id')!;
  const owned = await ownedKeyForUser(c, id);
  if (!owned) return c.json({ error: 'Key not found' }, 404);
  // Cut any live SSE subscribers so the dashboard sees a clean disconnect.
  // Broker availability shouldn't block the soft-delete — clients reconcile
  // on the next keys refetch regardless.
  await notifyDisabledBestEffort(id, 'deleteKey');
  await getRepo().apiKeys.softDelete(id);
  return c.json({ ok: true });
};

export const rotateKey = async (c: CtxWithJson<typeof rotateKeyBody>) => {
  const id = c.req.param('id')!;
  const owned = await ownedKeyForUser(c, id);
  if (!owned) return c.json({ error: 'Key not found' }, 404);

  const result = await writeKeyForRequest(owned, c.req.valid('json'));
  if (!result.ok) return c.json({ error: result.error }, result.status);
  const [knownUpstreamIds, clientSettings] = await Promise.all([
    loadKnownUpstreamIds(),
    getRepo().clientSettings.get('key', id),
  ]);
  return c.json(apiKeyToJson(result.key, knownUpstreamIds, clientSettings));
};

export const updateKey = async (c: CtxWithJson<typeof updateKeyBody>) => {
  const id = c.req.param('id')!;
  const body = c.req.valid('json');

  const hasKeyRowUpdate = body.name !== undefined
    || body.enabled !== undefined
    || body.upstream_ids !== undefined
    || body.dump_retention_seconds !== undefined;

  if (!hasKeyRowUpdate && body.client_settings === undefined) {
    return c.json({ error: 'Provide a new name, enabled state, upstream selection, dump retention, or client settings to update.' }, 400);
  }

  const owned = await ownedKeyForUser(c, id);
  if (!owned) return c.json({ error: 'Key not found' }, 404);

  const knownUpstreamIds = await loadKnownUpstreamIds();
  if (body.upstream_ids !== undefined) {
    const err = unknownUpstreamIdsError(body.upstream_ids, knownUpstreamIds);
    if (err) return c.json({ error: err }, 400);
  }

  const repo = getRepo();
  const updated = hasKeyRowUpdate
    ? await repo.apiKeys.update(id, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.upstream_ids !== undefined ? { upstreamIds: body.upstream_ids } : {}),
        ...(body.dump_retention_seconds !== undefined ? { dumpRetentionSeconds: body.dump_retention_seconds } : {}),
      })
    : owned;
  if (updated === null) throw new Error(`API key disappeared during update: ${id}`);

  if (body.client_settings !== undefined) {
    await repo.clientSettings.save('key', id, body.client_settings);
  }
  const clientSettings = body.client_settings ?? await repo.clientSettings.get('key', id);

  if (body.dump_retention_seconds !== undefined && body.dump_retention_seconds !== owned.dumpRetentionSeconds) {
    const previous = owned.dumpRetentionSeconds;
    const next = body.dump_retention_seconds;
    if (next === null && previous !== null) await notifyDisabledBestEffort(id, 'updateKey retention disable');
  }

  return c.json(apiKeyToJson(updated, knownUpstreamIds, clientSettings));
};
