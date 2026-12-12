import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { decodeUpstreamFlagOverrides, decodeUpstreamManualModel, decodeUpstreamModel } from '../../src/repo/upstream-codecs.ts';
import { migrationSqlByFilename } from '../repo/test-sqlite.ts';
import { parseFlagOverridesWire } from '@floway-dev/upstream';

const MIGRATION = '0107_rename_custom_tool_shim_flag.sql';

const cachedModelJson = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  id: 'm1',
  upstreamModelId: 'm1',
  kind: 'chat',
  limits: {},
  endpoints: { openaiChatCompletions: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  enabledFlags: ['strip-billing-attribution'],
  ...overrides,
});

test('migration 0107 renames openai-responses-custom-tool-shim to custom-tool-shim and backfills warm defaults', () => {
  const db = new DatabaseSync(':memory:');
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === MIGRATION) {
      const insertUpstream = db.prepare(`
        INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, flag_overrides, hue)
        VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}', ?, 210)
      `);
      const insertManual = db.prepare(`
        INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
        VALUES (?, ?, ?, ?, 'chat', ?)
      `);
      const insertCached = db.prepare(`
        INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
        VALUES (?, ?, ?, 'chat', ?, 0, ?)
      `);

      // 1. Kimi Code with explicit old flag override false + cached old enabledFlags & flagOverrides.
      insertUpstream.run('up_kimi', 'kimi-code', 'Kimi', JSON.stringify({
        'openai-responses-custom-tool-shim': false,
        'vendor-qwen': true,
      }));
      insertCached.run('up_kimi', 'kimi-k3', 'k3', 'auto', cachedModelJson({
        id: 'kimi-k3',
        upstreamModelId: 'k3',
        enabledFlags: ['openai-responses-custom-tool-shim', 'strip-billing-attribution'],
        flagOverrides: { 'openai-responses-custom-tool-shim': true },
      }));

      // 2. Custom upstream with no override (default flips to on), one auto model, one manual model opting out.
      insertUpstream.run('up_custom', 'custom', 'Custom', JSON.stringify({}));
      insertManual.run('up_custom', 0, 'm-opt-out', 'm-opt-out', JSON.stringify({
        upstreamModelId: 'm-opt-out',
        kind: 'chat',
        endpoints: { openaiResponses: {} },
        flagOverrides: { 'openai-responses-custom-tool-shim': false },
      }));
      insertManual.run('up_custom', 1, 'm-inherit', 'm-inherit', JSON.stringify({
        upstreamModelId: 'm-inherit',
        kind: 'chat',
        endpoints: { openaiChatCompletions: {} },
      }));
      insertCached.run('up_custom', 'm-auto', 'm-auto', 'auto', cachedModelJson({ id: 'm-auto', upstreamModelId: 'm-auto' }));
      insertCached.run('up_custom', 'm-opt-out', 'm-opt-out', 'manual', cachedModelJson({
        id: 'm-opt-out',
        upstreamModelId: 'm-opt-out',
        endpoints: { openaiResponses: {} },
      }));
      insertCached.run('up_custom', 'm-inherit', 'm-inherit', 'manual', cachedModelJson({
        id: 'm-inherit',
        upstreamModelId: 'm-inherit',
      }));

      // 3. Ollama upstream explicitly opting out at upstream level, plus Vertex inheriting new default.
      insertUpstream.run('up_ollama', 'ollama', 'Ollama', JSON.stringify({
        'openai-responses-custom-tool-shim': false,
      }));
      insertCached.run('up_ollama', 'llama', 'llama', 'auto', cachedModelJson({ id: 'llama', upstreamModelId: 'llama' }));

      insertUpstream.run('up_vertex', 'vertex', 'Vertex', JSON.stringify({}));
      insertCached.run('up_vertex', 'gemini', 'gemini', 'manual', cachedModelJson({ id: 'gemini', upstreamModelId: 'gemini' }));

      // 4. Azure (default remains false) stays untouched.
      insertUpstream.run('up_azure', 'azure', 'Azure', JSON.stringify({}));
      insertCached.run('up_azure', 'gpt-5', 'gpt-5', 'manual', cachedModelJson({
        id: 'gpt-5',
        upstreamModelId: 'gpt-5',
        endpoints: { openaiResponses: {} },
      }));

      // 5. Copilot: Chat-only auto model gets per-model custom-tool-shim; Responses model stays off.
      insertUpstream.run('up_copilot', 'copilot', 'Copilot', JSON.stringify({}));
      insertCached.run('up_copilot', 'gpt-4o', 'gpt-4o', 'auto', cachedModelJson({
        id: 'gpt-4o',
        upstreamModelId: 'gpt-4o',
        endpoints: { openaiChatCompletions: {} },
      }));
      insertCached.run('up_copilot', 'gpt-5-codex', 'gpt-5-codex', 'auto', cachedModelJson({
        id: 'gpt-5-codex',
        upstreamModelId: 'gpt-5-codex',
        endpoints: { openaiResponses: {} },
      }));
    }
    db.exec(sql);
    if (filename === MIGRATION) break;
  }

  const getOverrides = (id: string) => {
    const row = db.prepare('SELECT flag_overrides FROM upstreams WHERE id = ?').get(id) as { flag_overrides: string };
    const decoded = decodeUpstreamFlagOverrides(row.flag_overrides, id);
    expect(() => parseFlagOverridesWire(decoded)).not.toThrow();
    return decoded;
  };
  const getCached = (upstreamId: string, modelId: string) => {
    const row = db.prepare('SELECT model_json FROM upstream_models WHERE upstream_id = ? AND model_id = ?').get(upstreamId, modelId) as { model_json: string };
    return decodeUpstreamModel(row.model_json, upstreamId);
  };

  expect(getOverrides('up_kimi')).toEqual({ 'custom-tool-shim': false, 'vendor-qwen': true });
  const kimiCached = getCached('up_kimi', 'kimi-k3');
  expect(kimiCached.enabledFlags).toContain('custom-tool-shim');
  expect(kimiCached.enabledFlags).not.toContain('openai-responses-custom-tool-shim');
  expect(kimiCached.flagOverrides).toEqual({ 'custom-tool-shim': true });

  const manualOptOut = db.prepare("SELECT config_json FROM upstream_manual_models WHERE upstream_id = 'up_custom' AND public_model_id = 'm-opt-out'").get() as { config_json: string };
  expect(decodeUpstreamManualModel(manualOptOut.config_json, 'up_custom').flagOverrides).toEqual({ 'custom-tool-shim': false });
  expect(getCached('up_custom', 'm-auto').enabledFlags).toContain('custom-tool-shim');
  expect(getCached('up_custom', 'm-inherit').enabledFlags).toContain('custom-tool-shim');
  expect(getCached('up_custom', 'm-opt-out').enabledFlags).not.toContain('custom-tool-shim');

  expect(getOverrides('up_ollama')).toEqual({ 'custom-tool-shim': false });
  expect(getCached('up_ollama', 'llama').enabledFlags).not.toContain('custom-tool-shim');
  expect(getCached('up_vertex', 'gemini').enabledFlags).toContain('custom-tool-shim');
  expect(getCached('up_azure', 'gpt-5').enabledFlags).not.toContain('custom-tool-shim');

  const copilotChat = getCached('up_copilot', 'gpt-4o');
  expect(copilotChat.enabledFlags).toContain('custom-tool-shim');
  expect(copilotChat.flagOverrides).toEqual({ 'custom-tool-shim': true });

  const copilotResponses = getCached('up_copilot', 'gpt-5-codex');
  expect(copilotResponses.enabledFlags).not.toContain('custom-tool-shim');
  expect(copilotResponses.flagOverrides).toBeUndefined();

  db.close();
});
