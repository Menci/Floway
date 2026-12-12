import { expect, test } from 'vitest';

import { config, record } from './fixtures.ts';
import {
  assertKimiCodeUpstreamRecord,
  kimiCodeStateSurvivesConfigChange,
  parseKimiCodeConfigFromSnapshot,
  parseKimiCodeUpstreamConfig,
} from '../src/config.ts';
import { toUpstreamSnapshot } from '@floway-dev/upstream';

test('Kimi Code config chooses a coding region and requires a credential', () => {
  expect(parseKimiCodeUpstreamConfig(config)).toEqual(config);
  expect(parseKimiCodeUpstreamConfig({ ...config, region: 'overseas' }).region).toBe('overseas');
  for (const invalid of [{ ...config, region: 'elsewhere' }, { ...config, apiKey: '' }]) expect(() => parseKimiCodeUpstreamConfig(invalid)).toThrow();
  expect(assertKimiCodeUpstreamRecord(record()).config).toEqual(config);
  expect(() => assertKimiCodeUpstreamRecord(record({ kind: 'custom' }))).toThrow(TypeError);
});

test('Kimi Code state follows the credential through regional configuration changes', () => {
  expect(kimiCodeStateSurvivesConfigChange(config, { ...config, region: 'overseas' })).toBe(true);
  expect(kimiCodeStateSurvivesConfigChange({ ...config, region: 'overseas' }, config)).toBe(true);
  const replacement = { ...config, apiKey: 'sk-kimi-fake-replacement-key' };
  expect(kimiCodeStateSurvivesConfigChange(config, replacement)).toBe(false);
  expect(kimiCodeStateSurvivesConfigChange(replacement, config)).toBe(false);
});

test('parseKimiCodeConfigFromSnapshot memoizes parsed config per snapshot instance', () => {
  const firstSnapshot = toUpstreamSnapshot({ ...record(), version: 1 });
  const secondSnapshot = toUpstreamSnapshot({ ...record(), version: 1 });

  const first = parseKimiCodeConfigFromSnapshot(firstSnapshot);
  expect(parseKimiCodeConfigFromSnapshot(firstSnapshot)).toBe(first);
  expect(parseKimiCodeConfigFromSnapshot(secondSnapshot)).not.toBe(first);
});
