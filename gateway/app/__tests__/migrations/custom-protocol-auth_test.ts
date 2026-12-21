import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { decodeUpstreamConfig, migrationSqlByFilename } from '@floway-dev/gateway-repo/testing';

const MIGRATION = '0100_custom_protocol_auth.sql';

const migratedConfigs = (): Record<string, unknown> => {
  const db = new DatabaseSync(':memory:');
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === MIGRATION) {
      db.prepare(`
        INSERT INTO upstreams (id, provider, name, created_at, updated_at, config_json, hue, config_version)
        VALUES
          ('up_none', 'custom', 'None', '', '', '{"baseUrl":"https://none.example","authStyle":"none","endpoints":{},"ingressHeadersRules":[]}', 210, 4),
          ('up_bearer', 'custom', 'Bearer', '', '', '{"baseUrl":"https://bearer.example","authStyle":"bearer","apiKey":"sk-bearer","modelsFetch":{"enabled":false},"endpoints":{},"ingressHeadersRules":[]}', 210, 5),
          ('up_models_fetch_override', 'custom', 'Fetch override', '', '', '{"baseUrl":"https://override.example","authStyle":"bearer","apiKey":"sk-override","modelsFetch":{"enabled":true,"authStyle":"anthropic"},"endpoints":{},"ingressHeadersRules":[]}', 210, 6),
          ('up_missing', 'custom', 'Missing', '', '', '{"baseUrl":"https://missing.example","endpoints":{},"ingressHeadersRules":[]}', 210, 7),
          ('up_unrelated', 'azure', 'Azure', '', '', '{"endpoint":"https://azure.example","apiKey":"az-key","models":[]}', 210, 8)
      `).run();
    }
    db.exec(sql);
    if (filename === MIGRATION) break;
  }
  const rows = db.prepare('SELECT id, config_json AS config, config_version AS version FROM upstreams').all() as { id: string; config: string; version: number }[];
  db.close();
  return Object.fromEntries(rows.map(row => [row.id, { config: decodeUpstreamConfig(row.config, row.id), version: row.version }]));
};

test('migration 0100 moves authStyle into modelsFetch and stores anonymous custom upstreams as an empty API key', () => {
  const rows = migratedConfigs() as Record<string, { config: Record<string, unknown>; version: number }>;
  for (const [id, expectedApiKey, expectedEnabled, expectedAuthStyle, expectedVersion] of [
    ['up_none', '', false, 'bearer', 5],
    ['up_bearer', 'sk-bearer', false, 'bearer', 6],
    ['up_models_fetch_override', 'sk-override', true, 'x-api-key', 7],
    ['up_missing', '', false, 'bearer', 8],
  ] as const) {
    const config = rows[id]!.config;
    expect(config.apiKey).toBe(expectedApiKey);
    expect(config.modelsFetch).toEqual({ enabled: expectedEnabled, authStyle: expectedAuthStyle, endpoint: null });
    expect('authStyle' in config).toBe(false);
    expect(rows[id]!.version).toBe(expectedVersion);
  }
  const azure = rows.up_unrelated!;
  expect(azure.config).toEqual({ endpoint: 'https://azure.example', apiKey: 'az-key', models: [] });
  expect(azure.version).toBe(8);
});
