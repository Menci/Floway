// Admin-only CRUD for model aliases. Wire shape (snake_case) is in
// `@floway-dev/gateway-contracts`; this layer maps to the camelCase
// `ModelAliasRecord` the repo stores.

import type { Context } from 'hono';

import type { createAliasBody, updateAliasBody } from '../schemas.ts';
import type { ModelAlias } from '@floway-dev/gateway-contracts';
import type { ModelAliasRecord } from '@floway-dev/gateway-repo';
import { getRepo } from '@floway-dev/gateway-repo';
import { type CtxWithJson, shortId } from '@floway-dev/gateway-runtime';

const recordToWire = (record: ModelAliasRecord): ModelAlias => ({
  id: record.id,
  name: record.name,
  kind: record.kind,
  selection: record.selection,
  display_name: record.displayName,
  visible_in_models_list: record.visibleInModelsList,
  targets: record.targets,
  announced_metadata: record.announcedMetadata,
  sort_order: record.sortOrder,
  created_at: record.createdAt,
  updated_at: record.updatedAt,
});

const wireToRecord = (
  wire: Omit<ModelAlias, 'id' | 'sort_order' | 'created_at' | 'updated_at'>,
  meta: { id: string; sortOrder: number; createdAt: string; updatedAt: string },
): ModelAliasRecord => ({
  ...meta,
  name: wire.name,
  kind: wire.kind,
  selection: wire.selection,
  displayName: wire.display_name,
  visibleInModelsList: wire.visible_in_models_list,
  targets: wire.targets,
  announcedMetadata: wire.announced_metadata,
});

// Both D1 and node:sqlite raise a UNIQUE-constraint error naming the column;
// the repo layer's alias INSERT / UPDATE lets that bubble up so the route can
// translate a lost read-then-write race into a structured 409.
const isAliasNameCollision = (err: unknown): boolean =>
  err instanceof Error &&
  err.message.includes('UNIQUE constraint failed: model_aliases.name');

export const listAliases = async (c: Context) => {
  const records = await getRepo().modelAliases.list();
  return c.json(records.map(recordToWire));
};

export const createAlias = async (c: CtxWithJson<typeof createAliasBody>) => {
  const body = c.req.valid('json');
  const repo = getRepo();

  const existing = await repo.modelAliases.list();
  const now = new Date().toISOString();
  const record = wireToRecord(body, {
    id: shortId('alias'),
    sortOrder: body.sort_order ?? (existing.reduce((highest, item) => Math.max(highest, item.sortOrder), -1) + 1),
    createdAt: now,
    updatedAt: now,
  });
  try {
    await repo.modelAliases.insert(record);
  } catch (err) {
    if (isAliasNameCollision(err)) return c.json({ error: `Alias ${body.name} already exists` }, 409);
    throw err;
  }
  return c.json(recordToWire(record), 201);
};

export const updateAlias = async (c: CtxWithJson<typeof updateAliasBody>) => {
  const id = c.req.param('id')!;
  const body = c.req.valid('json');
  const repo = getRepo();

  const existing = await repo.modelAliases.getById(id);
  if (!existing) return c.json({ error: 'Alias not found' }, 404);

  const next = wireToRecord(body, {
    id: existing.id,
    // Preserve the original sortOrder unless the client explicitly overrides
    // it; createdAt belongs to the row's first-seen instant and never moves.
    sortOrder: body.sort_order ?? existing.sortOrder,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString(),
  });
  try {
    await repo.modelAliases.update(next);
  } catch (err) {
    if (isAliasNameCollision(err)) return c.json({ error: `Alias ${body.name} already exists` }, 409);
    throw err;
  }
  return c.json(recordToWire(next));
};

export const deleteAlias = async (c: Context) => {
  const id = c.req.param('id')!;
  // Idempotent — success whether or not a row existed. 204 keeps verb-shape
  // parity with DELETE /api/proxies/:id.
  await getRepo().modelAliases.delete(id);
  return c.body(null, 204);
};
