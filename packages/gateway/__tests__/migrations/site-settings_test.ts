import { expect, test } from 'vitest';

import { SqlRepo } from '../../src/repo/sql.ts';
import { createSqliteTestDb } from '../repo/test-sqlite.ts';
import { DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS } from '@floway-dev/agent-setup';

const savedRules = ['team/review-.*', 'codex-auto-review'];

test('fresh SQL settings default to a single rule and accept independent edits', async () => {
  const settings = new SqlRepo(await createSqliteTestDb()).siteSettings;
  expect(await settings.get()).toEqual({ siteName: null, codexAutoReviewFallbacks: DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS });
  await Promise.all([settings.save({ siteName: 'Existing' }), settings.save({ codexAutoReviewFallbacks: savedRules })]);
  expect(await settings.get()).toEqual({ siteName: 'Existing', codexAutoReviewFallbacks: savedRules });
  await settings.save({ codexAutoReviewFallbacks: [] });
  expect(await settings.get()).toEqual({ siteName: 'Existing', codexAutoReviewFallbacks: [] });
});
