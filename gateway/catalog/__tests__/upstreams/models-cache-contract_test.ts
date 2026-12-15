import { expect, test } from 'vitest';

import {
  AUTOMATIC_REFRESH_INTERVAL_MS,
  isModelsCacheDue,
  MAX_STORED_MODEL_ERROR_LENGTH,
  MODEL_CATALOG_REVISION,
  storedModelErrorMessage,
} from '../../src/upstreams/models-cache-contract.ts';

test('isModelsCacheDue uses the fixed 10 minute automatic interval for networked upstreams', () => {
  const cache = { revision: MODEL_CATALOG_REVISION, fetchedAt: 1_000, lastError: null };
  const dueAt = 1_000 + AUTOMATIC_REFRESH_INTERVAL_MS;

  expect(isModelsCacheDue(cache, dueAt - 1, true)).toBe(false);
  expect(isModelsCacheDue(cache, dueAt, true)).toBe(true);
  expect(isModelsCacheDue({ ...cache, revision: MODEL_CATALOG_REVISION - 1 }, dueAt - 1, true)).toBe(true);
  expect(isModelsCacheDue({ revision: MODEL_CATALOG_REVISION, fetchedAt: null, lastError: null }, dueAt - 1, true)).toBe(true);
});

test('refreshes revision 37 catalogs containing client presets even when just fetched', () => {
  expect(isModelsCacheDue({ revision: 37, fetchedAt: 1_000, lastError: null }, 1_001, true)).toBe(true);
});

test('isModelsCacheDue never expires local-only upstreams by TTL once projected at current revision', () => {
  const cache = { revision: MODEL_CATALOG_REVISION, fetchedAt: 1_000, lastError: null };
  const wayLater = 1_000 + 365 * 24 * 60 * 60_000;

  expect(isModelsCacheDue(cache, wayLater, false)).toBe(false);
});

test('storedModelErrorMessage truncates oversized error messages to the maximum length', () => {
  const exact = 'x'.repeat(MAX_STORED_MODEL_ERROR_LENGTH);
  expect(storedModelErrorMessage(exact)).toBe(exact);

  const oversized = 'x'.repeat(MAX_STORED_MODEL_ERROR_LENGTH + 50);
  const truncated = storedModelErrorMessage(oversized);
  expect(truncated.length).toBe(MAX_STORED_MODEL_ERROR_LENGTH);
  expect(truncated.endsWith('…')).toBe(true);
});
