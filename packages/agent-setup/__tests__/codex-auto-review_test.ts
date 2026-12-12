import { expect, test } from 'vitest';

import { codexAutoReviewFallbacksSchema, DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS, selectCodexAutoReviewer } from '../src/codex-auto-review.ts';

test('uses pattern order first and the published catalog order to break ties', () => {
  const slugs = ['general', 'review-9', 'review-2'];
  expect(selectCodexAutoReviewer(slugs, ['missing', 'review-\\d+', 'general'])).toBe('review-9');
  expect(selectCodexAutoReviewer(['general', 'review-2', 'review-9'], ['review-\\d+', 'general'])).toBe('review-2');
  expect(selectCodexAutoReviewer(slugs, ['general', 'review-\\d+'])).toBe('general');
});

test('matches the entire case-sensitive slug, including alternatives', () => {
  const slugs = ['review-v2', 'vendor/reviewer', 'Reviewer', 'reviewer'];
  expect(selectCodexAutoReviewer(slugs, ['review|reviewer'])).toBe('reviewer');
  expect(selectCodexAutoReviewer(['vendor/codex-auto-review'], DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS)).toBeNull();
  expect(selectCodexAutoReviewer(['codex-auto-review'], DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS)).toBe('codex-auto-review');
  expect(selectCodexAutoReviewer([], ['.*'])).toBeNull();
  expect(selectCodexAutoReviewer(slugs, [])).toBeNull();
});

test.each(['[', '', '   ', 'a)|(?:b'])('rejects an invalid or blank rule %j at its list index', pattern => {
  const result = codexAutoReviewFallbacksSchema.safeParse(['valid', pattern]);
  expect(result.error?.issues[0]?.path).toEqual([1]);
});
