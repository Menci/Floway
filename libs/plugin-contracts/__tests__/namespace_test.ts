import { describe, expect, test } from 'vitest';

import {
  formatNamespacedContributionId,
  isNamespacedContributionId,
  parseOwnedContributionSlug,
  PLUGIN_CONTRIBUTION_ID_PATTERN,
  PLUGIN_CONTRIBUTION_SLUG_PATTERN,
  PLUGIN_ID_PATTERN,
} from '../src/index.ts';

describe('plugin namespace grammar', () => {
  test('validates plugin IDs, slugs, namespaced IDs, and optional-namespace contribution IDs', () => {
    expect(PLUGIN_ID_PATTERN.test('acme.my_plugin-1')).toBe(true);
    expect(PLUGIN_ID_PATTERN.test('a'.repeat(64))).toBe(true);
    expect(PLUGIN_ID_PATTERN.test('a'.repeat(65))).toBe(false);
    expect(PLUGIN_ID_PATTERN.test('-leading-dash')).toBe(false);
    expect(PLUGIN_ID_PATTERN.test('Bad_Id')).toBe(false);

    expect(PLUGIN_CONTRIBUTION_SLUG_PATTERN.test('my-upstream-2')).toBe(true);
    expect(PLUGIN_CONTRIBUTION_SLUG_PATTERN.test('my.upstream')).toBe(false);

    expect(isNamespacedContributionId('acme.my_plugin-1:my-upstream')).toBe(true);
    expect(isNamespacedContributionId('my-upstream')).toBe(false);
    expect(isNamespacedContributionId('acme:one:two')).toBe(false);

    expect(PLUGIN_CONTRIBUTION_ID_PATTERN.test('my-upstream')).toBe(true);
    expect(PLUGIN_CONTRIBUTION_ID_PATTERN.test('acme.my_plugin-1:my-upstream')).toBe(true);
    expect(PLUGIN_CONTRIBUTION_ID_PATTERN.test('acme:one:two')).toBe(false);
    expect(PLUGIN_CONTRIBUTION_ID_PATTERN.test('Bad_Kind')).toBe(false);
  });

  test('formats and parses owned namespaced contribution slugs', () => {
    expect(formatNamespacedContributionId('acme.plugin', 'my-upstream')).toBe('acme.plugin:my-upstream');
    expect(parseOwnedContributionSlug('acme.plugin', 'acme.plugin:my-upstream')).toBe('my-upstream');
    expect(parseOwnedContributionSlug('acme.plugin', 'other.plugin:my-upstream')).toBeNull();
    expect(parseOwnedContributionSlug('acme.plugin', 'acme.plugin:my.upstream')).toBeNull();
  });
});
