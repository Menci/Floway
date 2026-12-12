import { expect, test } from 'vitest';

import { parseCustomConfigFromSnapshot } from '../src/config.ts';
import {
  assertCustomUpstreamRecord,
  CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
  customUpstreamRegistration,
} from '../src/index.ts';
import { assertEquals, assertThrows, stubUpstreamModel } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamRecord } from '@floway-dev/upstream';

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
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
};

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

test('openaiResponsesRetentionSeconds defaults to 0, validates bounds, and gates supportsOpenAIResponsesPreviousResponse', () => {
  expect(assertCustomUpstreamRecord(baseRecord).config.openaiResponsesRetentionSeconds).toBe(0);
  expect(
    assertCustomUpstreamRecord({
      ...baseRecord,
      config: { ...(baseRecord.config as Record<string, unknown>), openaiResponsesRetentionSeconds: 3600 },
    }).config.openaiResponsesRetentionSeconds,
  ).toBe(3600);
  expect(
    assertCustomUpstreamRecord({
      ...baseRecord,
      config: {
        ...(baseRecord.config as Record<string, unknown>),
        openaiResponsesRetentionSeconds: CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS,
      },
    }).config.openaiResponsesRetentionSeconds,
  ).toBe(CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS);

  for (const invalid of [-1, 1.5, '3600', null, CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS + 1]) {
    assertThrows(
      () => assertCustomUpstreamRecord({
        ...baseRecord,
        config: { ...(baseRecord.config as Record<string, unknown>), openaiResponsesRetentionSeconds: invalid },
      }),
      Error,
    );
  }

  const disabledSnapshot = toUpstreamSnapshot({ ...baseRecord, version: 1 });
  const enabledSnapshot = toUpstreamSnapshot({
    ...baseRecord,
    version: 1,
    config: { ...(baseRecord.config as Record<string, unknown>), openaiResponsesRetentionSeconds: 86400 },
  });
  const model = stubUpstreamModel();
  const storeFalseModel = stubUpstreamModel({ enabledFlags: ['openai-responses-store-false'] });

  expect(customUpstreamRegistration.supportsOpenAIResponsesPreviousResponse?.(disabledSnapshot, model)).toBe(false);
  expect(customUpstreamRegistration.supportsOpenAIResponsesPreviousResponse?.(enabledSnapshot, model)).toBe(true);
  expect(customUpstreamRegistration.supportsOpenAIResponsesPreviousResponse?.(enabledSnapshot, storeFalseModel)).toBe(false);
});
