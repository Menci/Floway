import { describe, expect, it } from 'vitest';

import en from '../../src/i18n/locales/en';
import { loadLocale } from '../../src/i18n/resources';
import { SUPPORTED_LANGUAGES } from '@floway-dev/gateway-contracts';
import { numberFormats, supportedLanguages } from '@floway-dev/web-i18n';
import { isPlural, leafEntries, leafKeys, pluralBase } from '@floway-dev/web-i18n/testing';

// The app fetches one locale per session, so the whole set is assembled here
// through the same loader map rather than from a list this file keeps of its
// own, which could fall behind a locale somebody added.
const locales = await Promise.all(
  supportedLanguages.map(async language => [language, await loadLocale(language)] as const),
);

// A locale key with no English counterpart is a defect in the resources, and
// the structural case above already names it; comparing against a stand-in
// would let this one pass on a value that happens to carry nothing.
const englishReference = (expected: Map<string, string>, key: string): string => {
  const reference = expected.get(key) ?? expected.get(`${pluralBase(key)}_other`);
  if (reference === undefined) throw new Error(`No English string for ${key}`);
  return reference;
};

const interpolations = (value: string): string[] =>
  [...value.matchAll(/\{\{[^}]+\}\}/g)].map(([match]) => match).sort();

const tags = (value: string): string[] =>
  [...value.matchAll(/<\/?[^>]+>/g)].map(([match]) => match).sort();

const formatNames = (value: string): string[] =>
  [...value.matchAll(/\{\{[^},]+,\s*([^}]+?)\s*\}\}/g)].map(([, name]) => name!);

describe('translation resources', () => {
  it('matches gateway-contracts supported languages', () => {
    expect(supportedLanguages).toEqual(SUPPORTED_LANGUAGES);
  });

  it('organizes strings by stable domain ownership', () => {
    expect(Object.keys(en.translation)).toEqual([
      'app',
      'common',
      'ui',
      'charts',
      'uiTextEditor',
      'upstreamWeb',
      'upstreamVendors',
      'auth',
      'upstreams',
      'models',
      'playground',
      'proxies',
      'search',
      'apiKeys',
      'apiDocs',
      'requests',
      'monitoring',
      'directory',
      'permissions',
      'quotas',
      'backupRestore',
      'plugins',
      'settings',
    ]);
  });

  it('keeps every locale structurally aligned with English', () => {
    const expected = [...new Set(leafKeys(en).map(pluralBase))].sort();

    for (const [language, resource] of locales) {
      expect([...new Set(leafKeys(resource).map(pluralBase))].sort(), language).toEqual(expected);
    }
  });

  it('gives every plural key an `other` form in every locale', () => {
    for (const [language, resource] of locales) {
      const keys = leafKeys(resource);
      const plurals = new Set(keys.filter(isPlural).map(pluralBase));
      for (const base of plurals) {
        expect(keys, `${language}: ${base}`).toContain(`${base}_other`);
      }
    }
  });

  it('preserves interpolation variables in every locale', () => {
    const expected = leafEntries(en);

    for (const [, resource] of locales) {
      for (const [key, value] of leafEntries(resource)) {
        const reference = englishReference(expected, key);
        expect(interpolations(value), key).toEqual(interpolations(reference));
      }
    }
  });

  // The formatter module throws on an unregistered name, but only for a key
  // that actually renders, so a typo can sit in a rarely-opened dialog.
  it('names a registered format at every interpolation that asks for one', () => {
    for (const [language, resource] of locales) {
      for (const [key, value] of leafEntries(resource)) {
        for (const name of formatNames(value)) {
          expect(Object.keys(numberFormats), `${language}: ${key}`).toContain(name);
        }
      }
    }
  });

  it('preserves rich-text tags in every locale', () => {
    const expected = leafEntries(en);

    for (const [, resource] of locales) {
      for (const [key, value] of leafEntries(resource)) {
        const reference = englishReference(expected, key);
        expect(tags(value), key).toEqual(tags(reference));
      }
    }
  });

  // WinUI button text is a concise single-word verb ("Save" / "保存"):
  // https://github.com/MicrosoftDocs/windows-dev-docs/blob/9faccce8e799865138ad3d9833c2e553cefeebbc/hub/apps/develop/ui/controls/buttons.md#L65
  // Consolidate plain save buttons under `ui.save` (mirroring `ui.cancel`) while
  // keeping multi-step compound actions ("Save and …" / "保存并…") distinct.
  it('reuses ui.save instead of per-surface or verbose save button labels', () => {
    const redundantSaveKeys = leafKeys(en)
      .filter(key => key !== 'translation.ui.save' && key.endsWith('.save'));
    expect(redundantSaveKeys).toEqual([]);

    const englishVerboseSaveLabels = [...leafEntries(en)]
      .filter(([key, value]) =>
        key !== 'translation.ui.save'
        && /^Save(?!\s+and\b)(?:\s+[a-z0-9-]+){0,5}$/i.test(value))
      .map(([key, value]) => `${key}: ${value}`);
    expect(englishVerboseSaveLabels).toEqual([]);

    const zhHans = locales.find(([language]) => language === 'zh-Hans')![1];
    const chineseVerboseSaveLabels = [...leafEntries(zhHans)]
      .filter(([key, value]) =>
        key !== 'translation.ui.save'
        && /^保存(?!并|后|此|已|将|了)[\u4e00-\u9fffA-Za-z0-9 -]{0,16}$/.test(value))
      .map(([key, value]) => `${key}: ${value}`);
    expect(chineseVerboseSaveLabels).toEqual([]);
  });
});
