import { expect, test } from 'vitest';

import { assertCustomUpstreamRecord, parseCustomConfigFromSnapshot } from '../src/config.ts';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamRecord } from '@floway-dev/upstream';
import { CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS } from '@floway-dev/upstream-custom-shared';

const baseRecord: UpstreamRecord = {
  id: 'up_test',
  kind: 'custom',
  name: 'Test Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-04-29T00:00:00.000Z',
  updatedAt: '2026-04-29T00:00:00.000Z',
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-test',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
  },
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

test('assertCustomUpstreamRecord validates clientProfile and clears null', () => {
  const config = (clientProfile: unknown) => ({ ...(baseRecord.config as Record<string, unknown>), clientProfile });
  expect(assertCustomUpstreamRecord({ ...baseRecord, config: config('claude-code') }).config.clientProfile).toBe('claude-code');
  expect(assertCustomUpstreamRecord({ ...baseRecord, config: config(null) }).config.clientProfile).toBeUndefined();
  expect(assertCustomUpstreamRecord({ ...baseRecord, config: config(undefined) }).config.clientProfile).toBeUndefined();
  for (const invalid of ['other', '', 42, {}]) {
    expect(() => assertCustomUpstreamRecord({ ...baseRecord, config: config(invalid) })).toThrow('clientProfile must be one of claude-code');
  }
});

test('assertCustomUpstreamRecord canonicalizes ingress header rules without collapsing empty values', () => {
  const { config } = assertCustomUpstreamRecord({
    ...baseRecord,
    config: {
      ...(baseRecord.config as Record<string, unknown>),
      ingressHeadersRules: [
        { key: ' X-Request-ID ', value: null },
        { key: 'X-Empty', value: '' },
        { key: 'X-Route', value: ' configured ' },
        { key: 'API-Key', value: 'resource-key' },
      ],
    },
  });

  assertEquals(config.ingressHeadersRules, [
    { key: 'x-request-id', value: null },
    { key: 'x-empty', value: '' },
    { key: 'x-route', value: 'configured' },
    { key: 'api-key', value: 'resource-key' },
  ]);
});

test('assertCustomUpstreamRecord rejects invalid ingress header rules', () => {
  for (const rules of [
    [{ key: 'X-Route', value: null }, { key: 'x-route', value: null }],
    [{ key: 'bad header', value: null }],
    [{ key: 'x-route', value: 'ok\r\nnot-ok' }],
    [{ key: 'Anthropic-Beta', value: null }],
    [{ key: 'Authorization', value: null }],
    [{ key: 'CF-Ray', value: null }],
  ]) {
    assertThrows(
      () => assertCustomUpstreamRecord({
        ...baseRecord,
        config: { ...(baseRecord.config as Record<string, unknown>), ingressHeadersRules: rules },
      }),
      Error,
    );
  }
});

test('assertCustomUpstreamRecord rejects malformed opaque config instead of dropping endpoints', () => {
  assertThrows(
    () =>
      assertCustomUpstreamRecord({
        ...baseRecord,
        config: {
          ...(baseRecord.config as Record<string, unknown>),
          endpoints: { bogus: {} },
        },
      }),
    Error,
  );

  assertThrows(
    () =>
      assertCustomUpstreamRecord({
        ...baseRecord,
        config: {
          ...(baseRecord.config as Record<string, unknown>),
          pathOverrides: { models: '/models' },
        },
      }),
    Error,
  );
});

test('parseCustomConfigFromSnapshot memoizes parsed config per snapshot instance', () => {
  const firstSnapshot = toUpstreamSnapshot({ ...baseRecord, version: 1 });
  const secondSnapshot = toUpstreamSnapshot({ ...baseRecord, version: 1 });

  const first = parseCustomConfigFromSnapshot(firstSnapshot);
  expect(parseCustomConfigFromSnapshot(firstSnapshot)).toBe(first);
  expect(parseCustomConfigFromSnapshot(secondSnapshot)).not.toBe(first);
});

test('openaiResponsesRetentionSeconds defaults to 0 and validates bounds', () => {
  expect(assertCustomUpstreamRecord(baseRecord).config.openaiResponsesRetentionSeconds).toBe(0);
  expect(
    assertCustomUpstreamRecord({
      ...baseRecord,
      config: {
        ...(baseRecord.config as Record<string, unknown>),
        openaiResponsesRetentionSeconds: CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
      },
    }).config.openaiResponsesRetentionSeconds,
  ).toBe(CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS);

  for (const invalid of [-1, 1.5, '3600', CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS + 1]) {
    assertThrows(
      () => assertCustomUpstreamRecord({
        ...baseRecord,
        config: { ...(baseRecord.config as Record<string, unknown>), openaiResponsesRetentionSeconds: invalid },
      }),
      Error,
    );
  }
});

test('openaiResponsesWebSocket defaults to false and validates boolean type', () => {
  expect(assertCustomUpstreamRecord(baseRecord).config.openaiResponsesWebSocket).toBe(false);
  expect(
    assertCustomUpstreamRecord({
      ...baseRecord,
      config: { ...(baseRecord.config as Record<string, unknown>), openaiResponsesWebSocket: true },
    }).config.openaiResponsesWebSocket,
  ).toBe(true);

  assertThrows(
    () => assertCustomUpstreamRecord({
      ...baseRecord,
      config: { ...(baseRecord.config as Record<string, unknown>), openaiResponsesWebSocket: null },
    }),
    Error,
  );
});

test('metadataProviders normalizes empty values to undefined, preserves order, and rejects invalid or duplicate IDs', () => {
  const withProviders = (metadataProviders: unknown) => ({
    ...(baseRecord.config as Record<string, unknown>),
    metadataProviders,
  });

  expect(assertCustomUpstreamRecord(baseRecord).config.metadataProviders).toBeUndefined();
  expect(assertCustomUpstreamRecord({ ...baseRecord, config: withProviders(null) }).config.metadataProviders).toBeUndefined();
  expect(assertCustomUpstreamRecord({ ...baseRecord, config: withProviders([]) }).config.metadataProviders).toBeUndefined();
  expect(
    assertCustomUpstreamRecord({
      ...baseRecord,
      config: withProviders(['acme.meta:second', 'acme.meta:first']),
    }).config.metadataProviders,
  ).toEqual(['acme.meta:second', 'acme.meta:first']);

  for (const invalid of [
    'acme.meta:first',
    ['bare-slug'],
    [''],
    ['acme.meta:dup', 'acme.meta:dup'],
    ['Bad_Plugin:slug'],
    [123],
  ]) {
    assertThrows(
      () => assertCustomUpstreamRecord({ ...baseRecord, config: withProviders(invalid) }),
      Error,
    );
  }
});
