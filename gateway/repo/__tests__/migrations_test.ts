import { test } from 'vitest';

import { SqlRepo } from '../src/sql.ts';
import { createSqlJsDatabase, createSqliteTestDb, migrationSqlByFilename, wrapSqlJsDatabase } from './test-sqlite.ts';
import { assertEquals } from '@floway-dev/test-utils';
import { STUB_UPSTREAM_OPTIONS } from '@floway-dev/upstream/testing';
import { parseOptionOverridesWire } from '@floway-dev/upstream-shared';

// Migration filenames must start with a unique NNNN_ prefix so lexical order
// agrees with `wrangler d1 migrations apply`. These collisions predate the
// guard and are already applied in production, so renaming them would create
// new migration identities rather than repairing the old ones.
const KNOWN_DUPLICATE_PREFIXES: ReadonlySet<string> = new Set(['0011', '0025']);

test('every migration file has a unique numeric prefix', () => {
  const byPrefix = new Map<string, string[]>();
  for (const [filename] of migrationSqlByFilename) {
    const match = /^(\d{4})_/.exec(filename);
    assertEquals(match !== null, true, `migration filename must start with NNNN_: ${filename}`);
    const prefix = match![1];
    const bucket = byPrefix.get(prefix) ?? [];
    bucket.push(filename);
    byPrefix.set(prefix, bucket);
  }
  const collisions = [...byPrefix.entries()]
    .filter(([prefix, bucket]) => bucket.length > 1 && !KNOWN_DUPLICATE_PREFIXES.has(prefix))
    .map(([, bucket]) => bucket);
  assertEquals(collisions, [], `duplicate migration numbers: ${JSON.stringify(collisions)}`);
});

test('migration 0114 drops responses_upstream_links and its response-id index while preserving snapshot and prefix-state tables', async () => {
  const db = await createSqliteTestDb();
  const dropped = await db.prepare(
    `SELECT type, name FROM sqlite_master
     WHERE name IN ('responses_upstream_links', 'idx_upstream_responses_state_response')`,
  ).all<{ type: string; name: string }>();
  assertEquals(dropped.results, []);

  const kept = await db.prepare(
    `SELECT name FROM sqlite_master
     WHERE type = 'table' AND name IN ('responses_snapshots', 'upstream_responses_state')
     ORDER BY name`,
  ).all<{ name: string }>();
  assertEquals(kept.results.map(row => row.name), ['responses_snapshots', 'upstream_responses_state']);
});

test('migration 0115 renames legacy *.Audit access permissions while preserving other permissions and boolean values', async () => {
  const db = await createSqlJsDatabase();
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === '0115_rename_access_permissions.sql') break;
    db.run(sql);
  }
  db.run(
    `INSERT INTO access_records (principal_type, principal_id, scope_json, scope_key, sort_order, values_json, created_at, updated_at)
     VALUES
       ('user', 2, '{"kind":"upstreams"}', 'upstreams', 0, '{"Model.Use":true,"Upstream.Audit":true,"Upstream.Edit":"models"}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
       ('group', 3, '{"kind":"users"}', 'users', 0, '{"User.Audit":false,"Permission.Audit":true}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
       ('user', 2, '{"kind":"self"}', 'self', 0, '{"Permission.Audit":false}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
  );
  const migrationSql = migrationSqlByFilename.find(([filename]) => filename === '0115_rename_access_permissions.sql')![1];
  db.run(migrationSql);

  const [result] = db.exec('SELECT scope_key, values_json FROM access_records ORDER BY id');
  const rows = result!.values.map(([scopeKey, valuesJson]) => [scopeKey, JSON.parse(String(valuesJson))]);
  assertEquals(rows, [
    ['upstreams', { 'Model.Use': true }],
    ['upstreams', { 'Model.Use': true, 'Upstream.Edit': 'models', 'Upstream.View': true }],
    ['users', { 'User.ViewStats': false, 'Permission.View': true }],
    ['self', { 'Permission.View': false }],
  ]);
});

test('migration 0116 retires capture dump records and their files while keeping other dump records', async () => {
  const db = await createSqlJsDatabase();
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === '0116_retire_inline_dump_captures.sql') break;
    db.run(sql);
  }
  const insert = (id: string, upstreamDescriptor: string | null): void => {
    // A dump row may only reference files that were staged for it first.
    if (upstreamDescriptor !== null) {
      db.run(
        `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
         VALUES (json_extract('${upstreamDescriptor}', '$.key'), 'dump-response-upstream', json_array('key_x', '${id}'), 'staged', 0)`,
      );
    }
    db.run(
      `INSERT INTO dump_records (key_id, id, created_at, upstream_id, meta_json, request_headers_json, response_headers_json, request_body_descriptor, response_body_descriptor, response_upstream_body_descriptor)
       VALUES ('key_x', '${id}', 1, NULL, '{}', '[]', NULL, NULL, NULL, ${upstreamDescriptor === null ? 'NULL' : `'${upstreamDescriptor}'`})`,
    );
  };
  insert('captured', '{"key":"dumps/v1/captured.resp.up.gz","type":"capture"}');
  insert('events', '{"key":"dumps/v1/events.resp.up.gz","type":"events"}');
  insert('plain', null);
  db.run(migrationSqlByFilename.find(([filename]) => filename === '0116_retire_inline_dump_captures.sql')![1]);

  const [records] = db.exec('SELECT id FROM dump_records ORDER BY id');
  assertEquals(records!.values.map(([id]) => id), ['events', 'plain']);
  const [files] = db.exec('SELECT file_key, state FROM spilled_files');
  assertEquals(files!.values, [['dumps/v1/captured.resp.up.gz', 'retired'], ['dumps/v1/events.resp.up.gz', 'owned']]);
});

test('migration 0119 unifies chat and image kinds into generation across manual models, cached models, and aliases', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0119_unify_generation_model_kind.sql') break;
      db.run(sql);
    }

    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES (
        'up_1', 'custom', 'Custom', 1, 0, 0,
        '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
        '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
        NULL, '{}', '[]', '[]',
        NULL, NULL, NULL,
        40, 1780000000000,
        NULL, NULL, 0,
        210
      )
    `);

    const manualChatWithBlock = {
      upstreamModelId: 'gemini-3-pro',
      kind: 'chat',
      endpoints: { geminiGenerateContent: {} },
      chat: {
        modalities: { input: ['text', 'image'], output: ['text'] },
        reasoning: { effort: { supported: ['low', 'high'], default: 'low' } },
      },
    };
    const manualImage = {
      upstreamModelId: 'gpt-image-1',
      kind: 'image',
      endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
    };
    const manualEmbedding = {
      upstreamModelId: 'text-embedding-3-large',
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
    };
    db.run(
      `INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
       VALUES
         ('up_1', 0, 'gemini-3-pro', 'gemini-3-pro', 'chat', ?),
         ('up_1', 1, 'gpt-image-1', 'gpt-image-1', 'image', ?),
         ('up_1', 2, 'text-embedding-3-large', 'text-embedding-3-large', 'embedding', ?)`,
      [JSON.stringify(manualChatWithBlock), JSON.stringify(manualImage), JSON.stringify(manualEmbedding)],
    );

    const cachedBase = {
      limits: {},
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      options: STUB_UPSTREAM_OPTIONS,
    };
    const cachedChat = {
      ...cachedBase,
      id: 'gemini-3-pro',
      upstreamModelId: 'gemini-3-pro',
      kind: 'chat',
      endpoints: { geminiGenerateContent: {} },
      chat: { modalities: { input: ['text', 'image'], output: ['text'] } },
    };
    const cachedImage = {
      ...cachedBase,
      id: 'gpt-image-1',
      upstreamModelId: 'gpt-image-1',
      kind: 'image',
      endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
    };
    // Colliding (upstream_id, model_id) across chat and image must collapse cleanly without PK violation.
    const collidingChat = {
      ...cachedBase,
      id: 'dual-id',
      upstreamModelId: 'dual-id',
      kind: 'chat',
      endpoints: { geminiGenerateContent: {} },
      chat: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    };
    const collidingImage = {
      ...cachedBase,
      id: 'dual-id',
      upstreamModelId: 'dual-id',
      kind: 'image',
      endpoints: { openaiImagesGenerations: {} },
    };
    const cachedEmbedding = {
      ...cachedBase,
      id: 'dual-id',
      upstreamModelId: 'dual-id',
      kind: 'embedding',
      endpoints: { openaiEmbeddings: {} },
    };
    db.run(
      `INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
       VALUES
         ('up_1', 'gemini-3-pro', 'gemini-3-pro', 'chat', 'manual', 0, ?),
         ('up_1', 'gpt-image-1', 'gpt-image-1', 'image', 'manual', 0, ?),
         ('up_1', 'dual-id', 'dual-id', 'chat', 'auto', 0, ?),
         ('up_1', 'dual-id', 'dual-id', 'image', 'auto', 0, ?),
         ('up_1', 'dual-id', 'dual-id', 'embedding', 'auto', 0, ?)`,
      [
        JSON.stringify(cachedChat),
        JSON.stringify(cachedImage),
        JSON.stringify(collidingChat),
        JSON.stringify(collidingImage),
        JSON.stringify(cachedEmbedding),
      ],
    );

    db.run(
      `INSERT INTO model_aliases (id, name, kind, selection, display_name, visible_in_models_list, targets, announced_metadata_json, sort_order, created_at, updated_at)
       VALUES
         ('alias_chat', 'smart', 'chat', 'first-available', NULL, 1, '[{"target_model_id":"gemini-3-pro","rules":{}}]', '{"limits":{"max_output_tokens":4096},"chat":{"modalities":{"input":["text"],"output":["text"]}}}', 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
         ('alias_image', 'art', 'image', 'first-available', NULL, 1, '[{"target_model_id":"gpt-image-1","rules":{}}]', NULL, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
         ('alias_embed', 'vec', 'embedding', 'first-available', NULL, 1, '[{"target_model_id":"text-embedding-3-large","rules":{}}]', '{"limits":{"max_context_window_tokens":8192}}', 2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0119_unify_generation_model_kind.sql')![1]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));

    const manual = await repo.upstreamModels.listManualModels('up_1');
    assertEquals(manual.map(m => ({ id: m.upstreamModelId, kind: m.kind, generation: m.generation })), [
      {
        id: 'gemini-3-pro',
        kind: 'generation',
        generation: {
          modalities: { input: ['text', 'image'], output: ['text'] },
          reasoning: { effort: { supported: ['low', 'high'], default: 'low' } },
        },
      },
      {
        id: 'gpt-image-1',
        kind: 'generation',
        generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
      },
      {
        id: 'text-embedding-3-large',
        kind: 'embedding',
        generation: undefined,
      },
    ]);
    const [rawManual] = db.exec("SELECT config_json FROM upstream_manual_models WHERE upstream_model_id = 'gemini-3-pro'");
    assertEquals('chat' in JSON.parse(String(rawManual!.values[0]![0])), false);

    const cached = await repo.upstreamModels.listByUpstream('up_1');
    assertEquals(cached.map(({ model }) => ({ id: model.id, kind: model.kind, generation: model.generation })), [
      { id: 'dual-id', kind: 'embedding', generation: undefined },
      { id: 'dual-id', kind: 'generation', generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } } },
      { id: 'gemini-3-pro', kind: 'generation', generation: { modalities: { input: ['text', 'image'], output: ['text'] } } },
      { id: 'gpt-image-1', kind: 'generation', generation: { modalities: { input: ['text', 'image'], output: ['image'] } } },
    ]);

    const aliases = await repo.modelAliases.list();
    assertEquals(aliases.map(alias => ({ id: alias.id, kind: alias.kind, announcedMetadata: alias.announcedMetadata })), [
      {
        id: 'alias_chat',
        kind: 'generation',
        announcedMetadata: {
          limits: { max_output_tokens: 4096 },
          generation: { modalities: { input: ['text'], output: ['text'] } },
        },
      },
      { id: 'alias_image', kind: 'generation', announcedMetadata: null },
      { id: 'alias_embed', kind: 'embedding', announcedMetadata: { limits: { max_context_window_tokens: 8192 } } },
    ]);
  } finally {
    db.close();
  }
});

test('migration 0120 strips streamItemSerialization from upstreams, manual models, and cached upstream_models', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0120_drop_upstream_stream_item_serialization.sql') break;
      db.run(sql);
    }

    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES
        (
          'up_mixed', 'custom', 'Mixed', 1, 0, 0,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
          NULL, '{"streamItemSerialization":"always","instructionRole":"system"}', '[]', '[]',
          NULL, NULL, NULL,
          41, 1780000000000,
          NULL, NULL, 0,
          210
        ),
        (
          'up_solo', 'custom', 'Solo', 1, 0, 1,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
          NULL, '{"streamItemSerialization":"always"}', '[]', '[]',
          NULL, NULL, NULL,
          41, 1780000000000,
          NULL, NULL, 0,
          220
        )
    `);

    db.run(
      `INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
       VALUES
         ('up_mixed', 0, 'm-mixed', 'm-mixed', 'generation', ?),
         ('up_solo', 0, 'm-solo', 'm-solo', 'generation', ?)`,
      [
        JSON.stringify({
          upstreamModelId: 'm-mixed',
          kind: 'generation',
          endpoints: { anthropicMessages: {} },
          optionOverrides: { streamItemSerialization: 'always', stripPromptCacheKey: true },
        }),
        JSON.stringify({
          upstreamModelId: 'm-solo',
          kind: 'generation',
          endpoints: { anthropicMessages: {} },
          optionOverrides: { streamItemSerialization: 'always' },
        }),
      ],
    );

    const legacyOptions = { ...STUB_UPSTREAM_OPTIONS, streamItemSerialization: 'always' };
    db.run(
      `INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
       VALUES
         ('up_mixed', 'm-mixed', 'm-mixed', 'generation', 'manual', 0, ?),
         ('up_solo', 'm-solo', 'm-solo', 'generation', 'manual', 0, ?)`,
      [
        JSON.stringify({
          id: 'm-mixed',
          upstreamModelId: 'm-mixed',
          kind: 'generation',
          limits: {},
          endpoints: { anthropicMessages: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: legacyOptions,
          optionOverrides: { streamItemSerialization: 'always', stripPromptCacheKey: true },
        }),
        JSON.stringify({
          id: 'm-solo',
          upstreamModelId: 'm-solo',
          kind: 'generation',
          limits: {},
          endpoints: { anthropicMessages: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: legacyOptions,
          optionOverrides: { streamItemSerialization: 'always' },
        }),
      ],
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0120_drop_upstream_stream_item_serialization.sql')![1]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));

    const mixedUpstream = await repo.upstreams.getById('up_mixed');
    const soloUpstream = await repo.upstreams.getById('up_solo');
    assertEquals(mixedUpstream?.optionOverrides, { instructionRole: 'system' });
    assertEquals(soloUpstream?.optionOverrides, {});

    const [mixedManual] = await repo.upstreamModels.listManualModels('up_mixed');
    const [soloManual] = await repo.upstreamModels.listManualModels('up_solo');
    assertEquals(parseOptionOverridesWire(mixedManual!.optionOverrides), { stripPromptCacheKey: true });
    assertEquals(soloManual!.optionOverrides, undefined);
    const [rawSoloManual] = db.exec("SELECT config_json FROM upstream_manual_models WHERE upstream_id = 'up_solo'");
    assertEquals('optionOverrides' in JSON.parse(String(rawSoloManual!.values[0]![0])), false);

    const [mixedCached] = await repo.upstreamModels.listByUpstream('up_mixed');
    const [soloCached] = await repo.upstreamModels.listByUpstream('up_solo');
    assertEquals(mixedCached!.model.options, STUB_UPSTREAM_OPTIONS);
    assertEquals(parseOptionOverridesWire(mixedCached!.model.optionOverrides), { stripPromptCacheKey: true });
    assertEquals(soloCached!.model.options, STUB_UPSTREAM_OPTIONS);
    assertEquals(soloCached!.model.optionOverrides, undefined);
    const [rawSoloCached] = db.exec("SELECT model_json FROM upstream_models WHERE upstream_id = 'up_solo'");
    assertEquals('optionOverrides' in JSON.parse(String(rawSoloCached!.values[0]![0])), false);
  } finally {
    db.close();
  }
});

test('migration 0121 strips disableReasoningOnForcedToolChoice from upstreams, manual models, and cached upstream_models', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0121_drop_disable_reasoning_on_forced_tool_choice.sql') break;
      db.run(sql);
    }

    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES
        (
          'up_mixed', 'custom', 'Mixed', 1, 0, 0,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
          NULL, '{"disableReasoningOnForcedToolChoice":true,"instructionRole":"system"}', '[]', '[]',
          NULL, NULL, NULL,
          42, 1780000000000,
          NULL, NULL, 0,
          210
        ),
        (
          'up_solo', 'custom', 'Solo', 1, 0, 1,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
          NULL, '{"disableReasoningOnForcedToolChoice":true}', '[]', '[]',
          NULL, NULL, NULL,
          42, 1780000000000,
          NULL, NULL, 0,
          220
        )
    `);

    db.run(
      `INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
       VALUES
         ('up_mixed', 0, 'm-mixed', 'm-mixed', 'generation', ?),
         ('up_solo', 0, 'm-solo', 'm-solo', 'generation', ?)`,
      [
        JSON.stringify({
          upstreamModelId: 'm-mixed',
          kind: 'generation',
          endpoints: { anthropicMessages: {} },
          optionOverrides: { disableReasoningOnForcedToolChoice: true, stripPromptCacheKey: true },
        }),
        JSON.stringify({
          upstreamModelId: 'm-solo',
          kind: 'generation',
          endpoints: { anthropicMessages: {} },
          optionOverrides: { disableReasoningOnForcedToolChoice: true },
        }),
      ],
    );

    const legacyOptions = { ...STUB_UPSTREAM_OPTIONS, disableReasoningOnForcedToolChoice: true };
    db.run(
      `INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
       VALUES
         ('up_mixed', 'm-mixed', 'm-mixed', 'generation', 'manual', 0, ?),
         ('up_solo', 'm-solo', 'm-solo', 'generation', 'manual', 0, ?)`,
      [
        JSON.stringify({
          id: 'm-mixed',
          upstreamModelId: 'm-mixed',
          kind: 'generation',
          limits: {},
          endpoints: { anthropicMessages: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: legacyOptions,
          optionOverrides: { disableReasoningOnForcedToolChoice: true, stripPromptCacheKey: true },
        }),
        JSON.stringify({
          id: 'm-solo',
          upstreamModelId: 'm-solo',
          kind: 'generation',
          limits: {},
          endpoints: { anthropicMessages: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: legacyOptions,
          optionOverrides: { disableReasoningOnForcedToolChoice: true },
        }),
      ],
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0121_drop_disable_reasoning_on_forced_tool_choice.sql')![1]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));

    const mixedUpstream = await repo.upstreams.getById('up_mixed');
    const soloUpstream = await repo.upstreams.getById('up_solo');
    assertEquals(mixedUpstream?.optionOverrides, { instructionRole: 'system' });
    assertEquals(soloUpstream?.optionOverrides, {});

    const [mixedManual] = await repo.upstreamModels.listManualModels('up_mixed');
    const [soloManual] = await repo.upstreamModels.listManualModels('up_solo');
    assertEquals(parseOptionOverridesWire(mixedManual!.optionOverrides), { stripPromptCacheKey: true });
    assertEquals(soloManual!.optionOverrides, undefined);
    const [rawSoloManual] = db.exec("SELECT config_json FROM upstream_manual_models WHERE upstream_id = 'up_solo'");
    assertEquals('optionOverrides' in JSON.parse(String(rawSoloManual!.values[0]![0])), false);

    const [mixedCached] = await repo.upstreamModels.listByUpstream('up_mixed');
    const [soloCached] = await repo.upstreamModels.listByUpstream('up_solo');
    assertEquals(mixedCached!.model.options, STUB_UPSTREAM_OPTIONS);
    assertEquals(parseOptionOverridesWire(mixedCached!.model.optionOverrides), { stripPromptCacheKey: true });
    assertEquals(soloCached!.model.options, STUB_UPSTREAM_OPTIONS);
    assertEquals(soloCached!.model.optionOverrides, undefined);
    const [rawSoloCached] = db.exec("SELECT model_json FROM upstream_models WHERE upstream_id = 'up_solo'");
    assertEquals('optionOverrides' in JSON.parse(String(rawSoloCached!.values[0]![0])), false);
  } finally {
    db.close();
  }
});

test('migration 0122 discards reasoning.mandatory, migrates "none" effort to can_disable, and prunes empty blocks', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0122_replace_reasoning_mandatory_with_can_disable.sql') break;
      db.run(sql);
    }

    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES (
        'up_reasoning', 'custom', 'Reasoning', 1, 0, 0,
        '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
        '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
        NULL, '{}', '[]', '[]',
        NULL, NULL, NULL,
        43, 1780000000000,
        NULL, NULL, 0,
        210
      )
    `);

    db.run(
      `INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
       VALUES
         ('up_reasoning', 0, 'm-mandatory-effort', 'm-mandatory-effort', 'generation', ?),
         ('up_reasoning', 1, 'm-none-effort', 'm-none-effort', 'generation', ?),
         ('up_reasoning', 2, 'm-none-default', 'm-none-default', 'generation', ?),
         ('up_reasoning', 3, 'm-none-only', 'm-none-only', 'generation', ?),
         ('up_reasoning', 4, 'm-none-adaptive', 'm-none-adaptive', 'generation', ?),
         ('up_reasoning', 5, 'm-mandatory-modalities', 'm-mandatory-modalities', 'generation', ?),
         ('up_reasoning', 6, 'm-mandatory-sole', 'm-mandatory-sole', 'generation', ?)`,
      [
        JSON.stringify({
          upstreamModelId: 'm-mandatory-effort',
          kind: 'generation',
          endpoints: { openaiResponses: {} },
          generation: { reasoning: { mandatory: true, effort: { supported: ['low', 'high'], default: 'high' } } },
        }),
        JSON.stringify({
          upstreamModelId: 'm-none-effort',
          kind: 'generation',
          endpoints: { openaiResponses: {} },
          generation: { reasoning: { effort: { supported: ['none', 'low', 'medium', 'high'], default: 'medium' } } },
        }),
        JSON.stringify({
          upstreamModelId: 'm-none-default',
          kind: 'generation',
          endpoints: { openaiResponses: {} },
          generation: { reasoning: { effort: { supported: ['none', 'low', 'high'], default: 'none' } } },
        }),
        JSON.stringify({
          upstreamModelId: 'm-none-only',
          kind: 'generation',
          endpoints: { openaiResponses: {} },
          generation: { reasoning: { effort: { supported: ['none'], default: 'none' } } },
        }),
        JSON.stringify({
          upstreamModelId: 'm-none-adaptive',
          kind: 'generation',
          endpoints: { openaiResponses: {} },
          generation: { reasoning: { effort: { supported: ['none'], default: 'none' }, adaptive: true } },
        }),
        JSON.stringify({
          upstreamModelId: 'm-mandatory-modalities',
          kind: 'generation',
          endpoints: { openaiResponses: {} },
          generation: { modalities: { input: ['text', 'image'], output: ['text'] }, reasoning: { mandatory: true } },
        }),
        JSON.stringify({
          upstreamModelId: 'm-mandatory-sole',
          kind: 'generation',
          endpoints: { openaiResponses: {} },
          generation: { reasoning: { mandatory: true } },
        }),
      ],
    );

    db.run(
      `INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
       VALUES
         ('up_reasoning', 'm-none', 'm-none', 'generation', 'auto', 0, ?),
         ('up_reasoning', 'm-false', 'm-false', 'generation', 'auto', 0, ?)`,
      [
        JSON.stringify({
          id: 'm-none',
          upstreamModelId: 'm-none',
          kind: 'generation',
          limits: {},
          endpoints: { openaiResponses: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: STUB_UPSTREAM_OPTIONS,
          generation: { modalities: { input: ['text'], output: ['text'] }, reasoning: { mandatory: true, effort: { supported: ['none', 'low', 'high'], default: 'high' } } },
        }),
        JSON.stringify({
          id: 'm-false',
          upstreamModelId: 'm-false',
          kind: 'generation',
          limits: {},
          endpoints: { openaiResponses: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: STUB_UPSTREAM_OPTIONS,
          generation: { reasoning: { mandatory: false } },
        }),
      ],
    );

    db.run(
      `INSERT INTO model_aliases (id, name, kind, selection, display_name, visible_in_models_list, targets, announced_metadata_json, sort_order, created_at, updated_at)
       VALUES
         ('alias-none', 'alias-none', 'generation', 'first-available', NULL, 1, '[{"target_model_id":"m-none","rules":{}}]', ?, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
         ('alias-sole', 'alias-sole', 'generation', 'first-available', NULL, 1, '[{"target_model_id":"m-false","rules":{}}]', ?, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      [
        JSON.stringify({ limits: { max_output_tokens: 8192 }, generation: { reasoning: { mandatory: true, effort: { supported: ['none', 'low', 'high'], default: 'none' } } } }),
        JSON.stringify({ generation: { reasoning: { mandatory: true } } }),
      ],
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0122_replace_reasoning_mandatory_with_can_disable.sql')![1]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));

    const manualModels = await repo.upstreamModels.listManualModels('up_reasoning');
    assertEquals(manualModels[0]!.generation, { reasoning: { effort: { supported: ['low', 'high'], default: 'high' } } });
    assertEquals(manualModels[1]!.generation, { reasoning: { effort: { supported: ['low', 'medium', 'high'], default: 'medium' }, can_disable: true } });
    assertEquals(manualModels[2]!.generation, { reasoning: { effort: { supported: ['low', 'high'], default: 'low' }, can_disable: true } });
    assertEquals(manualModels[3]!.generation, undefined);
    assertEquals(manualModels[4]!.generation, { reasoning: { adaptive: true, can_disable: true } });
    assertEquals(manualModels[5]!.generation, { modalities: { input: ['text', 'image'], output: ['text'] } });
    assertEquals(manualModels[6]!.generation, undefined);

    const cachedModels = await repo.upstreamModels.listByUpstream('up_reasoning');
    const cachedById = new Map(cachedModels.map(entry => [entry.model.id, entry.model]));
    assertEquals(cachedById.get('m-none')!.generation, {
      modalities: { input: ['text'], output: ['text'] },
      reasoning: { effort: { supported: ['low', 'high'], default: 'high' }, can_disable: true },
    });
    assertEquals(cachedById.get('m-false')!.generation, undefined);

    const noneAlias = await repo.modelAliases.getById('alias-none');
    const soleAlias = await repo.modelAliases.getById('alias-sole');
    assertEquals(noneAlias?.announcedMetadata, {
      limits: { max_output_tokens: 8192 },
      generation: { reasoning: { effort: { supported: ['low', 'high'], default: 'low' }, can_disable: true } },
    });
    assertEquals(soleAlias?.announcedMetadata, {});
  } finally {
    db.close();
  }
});

test('migration 0127 renames inbound-json-pack rows to inbound-pack while leaving other owner kinds untouched', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0127_rename_inbound_pack_owner_kind.sql') break;
      db.run(sql);
    }

    db.run(
      `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
       VALUES
         ('inbound-json-packs/v1/key-a/req-1.pack', 'inbound-json-pack', json_array('key-a', 'req-1'), 'staged', 9999999999999),
         ('responses/v1/key-a/item-1.json', 'responses-item', json_array('key-a', 'item-1'), 'staged', 9999999999999)`,
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0127_rename_inbound_pack_owner_kind.sql')![1]);

    const [rows] = db.exec('SELECT file_key, owner_kind FROM spilled_files ORDER BY file_key');
    assertEquals(rows!.values, [
      ['inbound-json-packs/v1/key-a/req-1.pack', 'inbound-pack'],
      ['responses/v1/key-a/item-1.json', 'responses-item'],
    ]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));
    assertEquals(
      await repo.spilledFiles.claimStagedInboundPack('claim-migrated', 'inbound-json-packs/v1/key-a/req-1.pack', 1000),
      true,
    );
    await repo.spilledFiles.stageInboundPack('inbound-packs/v1/key-a/req-2.pack', 'key-a', 'req-2', 9999999999999);
    const [staged] = db.exec("SELECT owner_kind FROM spilled_files WHERE file_key = 'inbound-packs/v1/key-a/req-2.pack'");
    assertEquals(staged!.values, [['inbound-pack']]);
  } finally {
    db.close();
  }
});

test('migration 0132 splits vendorDialect into atomic protocol options across upstreams, manual models, and cached upstream_models', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0132_split_vendor_dialect.sql') break;
      db.run(sql);
    }

    const baseCfg = '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}';
    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES
        (
          'up_ds', 'custom', 'DeepSeek', 1, 0, 0,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '${baseCfg}', NULL, '{"vendorDialect":"deepseek","stripPromptCacheKey":true}', '[]', '[]',
          NULL, NULL, NULL, 46, 1780000000000, NULL, NULL, 0, 210
        ),
        (
          'up_qwen', 'custom', 'Qwen', 1, 0, 1,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '${baseCfg}', NULL, '{"vendorDialect":"qwen"}', '[]', '[]',
          NULL, NULL, NULL, 46, 1780000000000, NULL, NULL, 0, 220
        ),
        (
          'up_mistral', 'custom', 'Mistral', 1, 0, 2,
          '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
          '${baseCfg}', NULL, '{"vendorDialect":"mistral"}', '[]', '[]',
          NULL, NULL, NULL, 46, 1780000000000, NULL, NULL, 0, 230
        )
    `);

    // Manual models: model-level 'standard' must explicitly override upstream 'deepseek';
    // an unknown legacy value removes optionOverrides cleanly when it was the sole key.
    db.run(
      `INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
       VALUES
         ('up_ds', 0, 'm-std', 'm-std', 'generation', ?),
         ('up_ds', 1, 'm-qwen', 'm-qwen', 'generation', ?),
         ('up_ds', 2, 'm-unknown', 'm-unknown', 'generation', ?)`,
      [
        JSON.stringify({
          upstreamModelId: 'm-std',
          kind: 'generation',
          endpoints: { openaiChatCompletions: {} },
          optionOverrides: { vendorDialect: 'standard' },
        }),
        JSON.stringify({
          upstreamModelId: 'm-qwen',
          kind: 'generation',
          endpoints: { openaiChatCompletions: {} },
          optionOverrides: { vendorDialect: 'qwen', instructionRole: 'system' },
        }),
        JSON.stringify({
          upstreamModelId: 'm-unknown',
          kind: 'generation',
          endpoints: { openaiChatCompletions: {} },
          optionOverrides: { vendorDialect: 'legacy-unknown' },
        }),
      ],
    );

    const {
      openaiChatCompletionsMaxTokensParam: _a,
      openaiChatCompletionsDisableThinkingStyle: _b,
      openaiChatCompletionsStreamUsage: _c,
      openaiChatCompletionsJsonSchemaFallback: _d,
      openaiChatCompletionsStrictFieldWhitelist: _e,
      openaiResponsesDisableThinkingStyle: _f,
      ...legacyBaseOptions
    } = STUB_UPSTREAM_OPTIONS;
    const pre0137StubOptions = {
      ...legacyBaseOptions,
      openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
      openaiResponsesDisableThinkingStyle: 'effort-none',
    };

    db.run(
      `INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
       VALUES
         ('up_ds', 'm-ds', 'm-ds', 'generation', 'manual', 0, ?),
         ('up_ds', 'm-std', 'm-std', 'generation', 'manual', 0, ?),
         ('up_mistral', 'm-mis', 'm-mis', 'generation', 'manual', 0, ?)`,
      [
        JSON.stringify({
          id: 'm-ds',
          upstreamModelId: 'm-ds',
          kind: 'generation',
          limits: {},
          endpoints: { openaiChatCompletions: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: { ...legacyBaseOptions, vendorDialect: 'deepseek' },
        }),
        JSON.stringify({
          id: 'm-std',
          upstreamModelId: 'm-std',
          kind: 'generation',
          limits: {},
          endpoints: { openaiChatCompletions: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: { ...legacyBaseOptions, vendorDialect: 'standard' },
          optionOverrides: { vendorDialect: 'standard' },
        }),
        JSON.stringify({
          id: 'm-mis',
          upstreamModelId: 'm-mis',
          kind: 'generation',
          limits: {},
          endpoints: { openaiChatCompletions: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: { ...legacyBaseOptions, vendorDialect: 'mistral' },
          optionOverrides: { vendorDialect: 'mistral' },
        }),
      ],
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0132_split_vendor_dialect.sql')![1]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));

    const dsUpstream = await repo.upstreams.getById('up_ds');
    const qwenUpstream = await repo.upstreams.getById('up_qwen');
    const mistralUpstream = await repo.upstreams.getById('up_mistral');
    assertEquals(dsUpstream?.optionOverrides, {
      stripPromptCacheKey: true,
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled',
      openaiChatCompletionsJsonSchemaFallback: 'downgrade-json-object',
    });
    assertEquals(qwenUpstream?.optionOverrides, {
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false',
      openaiResponsesDisableThinkingStyle: 'enable-thinking-false',
    });
    assertEquals(mistralUpstream?.optionOverrides, {
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsStrictFieldWhitelist: 'mistral',
    });

    const manualModels = await repo.upstreamModels.listManualModels('up_ds');
    const manualById = new Map(manualModels.map(m => [m.upstreamModelId, m]));
    assertEquals(parseOptionOverridesWire(manualById.get('m-std')!.optionOverrides), {
      openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
      openaiResponsesDisableThinkingStyle: 'effort-none',
    });
    assertEquals(parseOptionOverridesWire(manualById.get('m-qwen')!.optionOverrides), {
      instructionRole: 'system',
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false',
      openaiResponsesDisableThinkingStyle: 'enable-thinking-false',
    });
    assertEquals(manualById.get('m-unknown')!.optionOverrides, undefined);
    const [rawUnknownManual] = db.exec("SELECT config_json FROM upstream_manual_models WHERE upstream_id = 'up_ds' AND upstream_model_id = 'm-unknown'");
    assertEquals('optionOverrides' in JSON.parse(String(rawUnknownManual!.values[0]![0])), false);

    const dsCached = await repo.upstreamModels.listByUpstream('up_ds');
    const dsCachedById = new Map(dsCached.map(e => [e.model.id, e.model]));
    assertEquals(dsCachedById.get('m-ds')!.options, {
      ...pre0137StubOptions,
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'deepseek-thinking-disabled',
      openaiChatCompletionsContinuousUsageStats: false,
      openaiChatCompletionsJsonSchemaFallback: 'downgrade-json-object',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
      openaiResponsesDisableThinkingStyle: 'effort-none',
    });
    assertEquals(dsCachedById.get('m-std')!.options, pre0137StubOptions);
    assertEquals(parseOptionOverridesWire(dsCachedById.get('m-std')!.optionOverrides), {
      openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
      openaiChatCompletionsDisableThinkingStyle: 'effort-none',
      openaiChatCompletionsJsonSchemaFallback: 'native',
      openaiChatCompletionsStrictFieldWhitelist: 'none',
      openaiResponsesDisableThinkingStyle: 'effort-none',
    });

    const [mistralCached] = await repo.upstreamModels.listByUpstream('up_mistral');
    assertEquals(mistralCached!.model.options, {
      ...pre0137StubOptions,
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsStrictFieldWhitelist: 'mistral',
    });
    assertEquals(parseOptionOverridesWire(mistralCached!.model.optionOverrides), {
      openaiChatCompletionsMaxTokensParam: 'max_tokens',
      openaiChatCompletionsStrictFieldWhitelist: 'mistral',
    });
  } finally {
    db.close();
  }
});
test('migration 0133 backfills per-protocol target routing options on cached upstream_models', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0133_add_protocol_target_options.sql') break;
      db.run(sql);
    }

    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES (
        'up_targets', 'custom', 'Targets', 1, 0, 0,
        '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
        '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
        NULL, '{}', '[]', '[]',
        NULL, NULL, NULL, 47, 1780000000000, NULL, NULL, 0, 210
      )
    `);

    const {
      openaiChatCompletionsTargetProtocol: _a,
      openaiResponsesTargetProtocol: _b,
      anthropicMessagesTargetProtocol: _c,
      geminiGenerateContentTargetProtocol: _d,
      ...pre0133Options
    } = STUB_UPSTREAM_OPTIONS;

    db.run(
      `INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
       VALUES ('up_targets', 'm-1', 'm-1', 'generation', 'manual', 0, ?)`,
      [JSON.stringify({
        id: 'm-1',
        upstreamModelId: 'm-1',
        kind: 'generation',
        limits: {},
        endpoints: { openaiChatCompletions: {} },
        opaqueBlobCompatibilityScope: { bindToUpstream: true },
        options: pre0133Options,
      })],
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0133_add_protocol_target_options.sql')![1]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));
    const [cached] = await repo.upstreamModels.listByUpstream('up_targets');
    assertEquals(cached!.model.options, STUB_UPSTREAM_OPTIONS);
  } finally {
    db.close();
  }
});

test('migration 0134 backfills common usage accounting and message shaping options on cached upstream_models', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0134_add_common_shaping_options.sql') break;
      db.run(sql);
    }

    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES (
        'up_shaping', 'custom', 'Shaping', 1, 0, 0,
        '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
        '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
        NULL, '{}', '[]', '[]',
        NULL, NULL, NULL, 48, 1780000000000, NULL, NULL, 0, 210
      )
    `);

    const {
      usageReasoningTokensAccounting: _a,
      forceBreakPrefixCache: _b,
      mergeConsecutiveSameRole: _c,
      minMaxTokens: _d,
      budgetToEffortThresholds: _e,
      ...pre0134Options
    } = STUB_UPSTREAM_OPTIONS;

    db.run(
      `INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
       VALUES ('up_shaping', 'm-1', 'm-1', 'generation', 'manual', 0, ?)`,
      [JSON.stringify({
        id: 'm-1',
        upstreamModelId: 'm-1',
        kind: 'generation',
        limits: {},
        endpoints: { openaiChatCompletions: {} },
        opaqueBlobCompatibilityScope: { bindToUpstream: true },
        options: pre0134Options,
      })],
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0134_add_common_shaping_options.sql')![1]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));
    const [cached] = await repo.upstreamModels.listByUpstream('up_shaping');
    assertEquals(cached!.model.options, STUB_UPSTREAM_OPTIONS);
  } finally {
    db.close();
  }
});

test('migration 0135 backfills protocol-specific target and translation options on cached upstream_models', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0135_add_protocol_translation_options.sql') break;
      db.run(sql);
    }

    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES (
        'up_proto_opts', 'custom', 'ProtoOpts', 1, 0, 0,
        '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
        '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
        NULL, '{}', '[]', '[]',
        NULL, NULL, NULL, 49, 1780000000000, NULL, NULL, 0, 210
      )
    `);

    const {
      openaiChatCompletionsToolResultMedia: _a,
      anthropicMessagesFallbackMaxTokens: _b,
      geminiGenerateContentMissingThoughtSignature: _c,
      ...pre0135Options
    } = STUB_UPSTREAM_OPTIONS;

    db.run(
      `INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
       VALUES ('up_proto_opts', 'm-1', 'm-1', 'generation', 'manual', 0, ?)`,
      [JSON.stringify({
        id: 'm-1',
        upstreamModelId: 'm-1',
        kind: 'generation',
        limits: {},
        endpoints: { openaiChatCompletions: {} },
        opaqueBlobCompatibilityScope: { bindToUpstream: true },
        options: pre0135Options,
      })],
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0135_add_protocol_translation_options.sql')![1]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));
    const [cached] = await repo.upstreamModels.listByUpstream('up_proto_opts');
    assertEquals(cached!.model.options, STUB_UPSTREAM_OPTIONS);
  } finally {
    db.close();
  }
});

test('migration 0137 replaces openaiChatCompletionsContinuousUsageStats with openaiChatCompletionsStreamUsage across upstreams, manual models, and cached models', async () => {
  const db = await createSqlJsDatabase();
  try {
    for (const [filename, sql] of migrationSqlByFilename) {
      if (filename === '0137_replace_continuous_usage_stats_with_stream_usage.sql') break;
      db.run(sql);
    }

    db.run(`
      INSERT INTO upstreams (
        id, kind, name, enabled, usage_refresh_interval_minutes, sort_order,
        created_at, updated_at, version,
        config_json, state_json, option_overrides, disabled_public_model_ids, proxy_fallback_list_json,
        model_prefix, model_prefix_addressable, model_prefix_listed,
        models_cache_revision, models_cache_fetched_at,
        models_cache_error_message, models_cache_error_at, models_cache_failure_count,
        hue
      ) VALUES
        ('up_vllm', 'custom', 'vLLM', 1, 0, 0,
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
         '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
         NULL, '{"openaiChatCompletionsContinuousUsageStats":true,"stripPromptCacheKey":true}', '[]', '[]',
         NULL, NULL, NULL, 50, 1780000000000, NULL, NULL, 0, 210),
        ('up_std', 'custom', 'Std', 1, 0, 1,
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
         '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
         NULL, '{"openaiChatCompletionsContinuousUsageStats":false}', '[]', '[]',
         NULL, NULL, NULL, 50, 1780000000000, NULL, NULL, 0, 210),
        ('up_bad', 'custom', 'Bad', 1, 0, 2,
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1,
         '{"baseUrl":"https://example.com","apiKey":"","endpoints":{"openaiChatCompletions":{}},"ingressHeadersRules":[],"modelsFetch":{"enabled":false,"authStyle":"bearer"}}',
         NULL, '{"openaiChatCompletionsContinuousUsageStats":"legacy"}', '[]', '[]',
         NULL, NULL, NULL, 50, 1780000000000, NULL, NULL, 0, 210)
    `);

    db.run(
      `INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
       VALUES
         ('up_vllm', 0, 'm-cont', 'm-cont', 'generation', ?),
         ('up_vllm', 1, 'm-std', 'm-std', 'generation', ?),
         ('up_vllm', 2, 'm-bad', 'm-bad', 'generation', ?)`,
      [
        JSON.stringify({
          upstreamModelId: 'm-cont',
          kind: 'generation',
          endpoints: { openaiChatCompletions: {} },
          optionOverrides: { openaiChatCompletionsContinuousUsageStats: true },
        }),
        JSON.stringify({
          upstreamModelId: 'm-std',
          kind: 'generation',
          endpoints: { openaiChatCompletions: {} },
          optionOverrides: { openaiChatCompletionsContinuousUsageStats: false, instructionRole: 'system' },
        }),
        JSON.stringify({
          upstreamModelId: 'm-bad',
          kind: 'generation',
          endpoints: { openaiChatCompletions: {} },
          optionOverrides: { openaiChatCompletionsContinuousUsageStats: 'invalid' },
        }),
      ],
    );

    const { openaiChatCompletionsStreamUsage: _su, ...pre0137Base } = STUB_UPSTREAM_OPTIONS;

    db.run(
      `INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
       VALUES
         ('up_vllm', 'm-cont', 'm-cont', 'generation', 'manual', 0, ?),
         ('up_std', 'm-std', 'm-std', 'generation', 'manual', 0, ?),
         ('up_bad', 'm-bad', 'm-bad', 'generation', 'manual', 0, ?)`,
      [
        JSON.stringify({
          id: 'm-cont',
          upstreamModelId: 'm-cont',
          kind: 'generation',
          limits: {},
          endpoints: { openaiChatCompletions: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: { ...pre0137Base, openaiChatCompletionsContinuousUsageStats: true },
          optionOverrides: { openaiChatCompletionsContinuousUsageStats: true },
        }),
        JSON.stringify({
          id: 'm-std',
          upstreamModelId: 'm-std',
          kind: 'generation',
          limits: {},
          endpoints: { openaiChatCompletions: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: { ...pre0137Base, openaiChatCompletionsContinuousUsageStats: false },
          optionOverrides: { openaiChatCompletionsContinuousUsageStats: false },
        }),
        JSON.stringify({
          id: 'm-bad',
          upstreamModelId: 'm-bad',
          kind: 'generation',
          limits: {},
          endpoints: { openaiChatCompletions: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          options: { ...pre0137Base },
          optionOverrides: { openaiChatCompletionsContinuousUsageStats: 'invalid' },
        }),
      ],
    );

    db.run(migrationSqlByFilename.find(([filename]) => filename === '0137_replace_continuous_usage_stats_with_stream_usage.sql')![1]);

    const repo = new SqlRepo(wrapSqlJsDatabase(db));

    assertEquals((await repo.upstreams.getById('up_vllm'))?.optionOverrides, {
      stripPromptCacheKey: true,
      openaiChatCompletionsStreamUsage: 'continuous',
    });
    assertEquals((await repo.upstreams.getById('up_std'))?.optionOverrides, {
      openaiChatCompletionsStreamUsage: 'include-usage',
    });
    assertEquals((await repo.upstreams.getById('up_bad'))?.optionOverrides, {});

    const manualById = new Map((await repo.upstreamModels.listManualModels('up_vllm')).map(m => [m.upstreamModelId, m]));
    assertEquals(parseOptionOverridesWire(manualById.get('m-cont')!.optionOverrides), {
      openaiChatCompletionsStreamUsage: 'continuous',
    });
    assertEquals(parseOptionOverridesWire(manualById.get('m-std')!.optionOverrides), {
      instructionRole: 'system',
      openaiChatCompletionsStreamUsage: 'include-usage',
    });
    assertEquals(manualById.get('m-bad')!.optionOverrides, undefined);
    const [rawBadManual] = db.exec("SELECT config_json FROM upstream_manual_models WHERE upstream_id = 'up_vllm' AND upstream_model_id = 'm-bad'");
    assertEquals('optionOverrides' in JSON.parse(String(rawBadManual!.values[0]![0])), false);

    const [vllmCached] = await repo.upstreamModels.listByUpstream('up_vllm');
    assertEquals(vllmCached!.model.options, {
      ...STUB_UPSTREAM_OPTIONS,
      openaiChatCompletionsStreamUsage: 'continuous',
    });
    assertEquals(parseOptionOverridesWire(vllmCached!.model.optionOverrides), {
      openaiChatCompletionsStreamUsage: 'continuous',
    });

    const [stdCached] = await repo.upstreamModels.listByUpstream('up_std');
    assertEquals(stdCached!.model.options, STUB_UPSTREAM_OPTIONS);
    assertEquals(parseOptionOverridesWire(stdCached!.model.optionOverrides), {
      openaiChatCompletionsStreamUsage: 'include-usage',
    });

    const [badCached] = await repo.upstreamModels.listByUpstream('up_bad');
    assertEquals(badCached!.model.options, STUB_UPSTREAM_OPTIONS);
    assertEquals(badCached!.model.optionOverrides, undefined);
  } finally {
    db.close();
  }
});
