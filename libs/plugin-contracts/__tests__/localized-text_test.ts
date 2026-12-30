import { describe, expect, test } from 'vitest';

import {
  parsePluginLocalizedText,
  resolvePluginLocalizedText,
  type PluginLocalizedText,
} from '../src/index.ts';

describe('parsePluginLocalizedText', () => {
  test('accepts trimmed non-empty strings and BCP-47 localized maps with a required en entry', () => {
    expect(parsePluginLocalizedText('  Acme AI  ')).toEqual({ ok: true, value: 'Acme AI' });
    expect(parsePluginLocalizedText({
      en: '  Acme Provider  ',
      'zh-Hans': '  Acme 服务商  ',
      'pt-BR': 'Provedor Acme',
      'es-419': 'Proveedor Acme',
      'yue-Hant-HK': 'Acme 供應商',
    })).toEqual({
      ok: true,
      value: {
        en: 'Acme Provider',
        'zh-Hans': 'Acme 服务商',
        'pt-BR': 'Provedor Acme',
        'es-419': 'Proveedor Acme',
        'yue-Hant-HK': 'Acme 供應商',
      },
    });
  });

  test('rejects blank strings, non-objects, missing en, invalid locale keys, blank/non-string values, and case-colliding keys with issue paths', () => {
    // Use `JSON.parse` so `__proto__` is created as an own property.
    const withProto = JSON.parse('{"en":"Acme","__proto__":"bad"}') as unknown;
    const cases: ReadonlyArray<readonly [unknown, ReadonlyArray<readonly string[]>]> = [
      ['   ', [[]]],
      [null, [[]]],
      [123, [[]]],
      [['Acme'], [[]]],
      [{ EN: 'Wrong Case En' }, [['en']]],
      [{ en: 'Acme', 'zh-Hans': '   ' }, [['zh-Hans']]],
      [{ en: 'Acme', 'zh-Hans': 42 }, [['zh-Hans']]],
      [withProto, [['__proto__']]],
      [{ en: 'Acme', 'zh-Hans': '简体', 'zh-hans': '重复' }, [['zh-hans']]],
    ];

    for (const [input, expectedPaths] of cases) {
      const result = parsePluginLocalizedText(input);
      expect(result.ok, `expected reject for ${JSON.stringify(input)}`).toBe(false);
      if (!result.ok) {
        expect(result.issues.map(issue => issue.path)).toEqual(expectedPaths);
      }
    }
  });
});

describe('resolvePluginLocalizedText', () => {
  test('returns plain strings unchanged', () => {
    expect(resolvePluginLocalizedText('OpenAI', 'zh-Hans')).toBe('OpenAI');
  });

  test('resolves exact, case/underscore-normalized, prefix-truncated, Chinese fallback, and English fallback tags', () => {
    const bilingual: PluginLocalizedText = {
      en: 'Acme Provider',
      'zh-Hans': 'Acme 服务商',
      pt: 'Fornecedor Acme',
    };

    expect(resolvePluginLocalizedText(bilingual, 'zh-Hans')).toBe('Acme 服务商');
    expect(resolvePluginLocalizedText(bilingual, 'zh-hans')).toBe('Acme 服务商');
    expect(resolvePluginLocalizedText(bilingual, 'zh_Hans_CN')).toBe('Acme 服务商');
    expect(resolvePluginLocalizedText(bilingual, 'zh-CN')).toBe('Acme 服务商');
    expect(resolvePluginLocalizedText(bilingual, 'pt-BR')).toBe('Fornecedor Acme');
    expect(resolvePluginLocalizedText(bilingual, 'fr-FR')).toBe('Acme Provider');
    expect(resolvePluginLocalizedText(bilingual, '')).toBe('Acme Provider');

    const withTraditional: PluginLocalizedText = {
      en: 'Acme Provider',
      'zh-Hans': 'Acme 服务商',
      'zh-Hant': 'Acme 供應商',
    };
    expect(resolvePluginLocalizedText(withTraditional, 'zh-Hant-TW')).toBe('Acme 供應商');
  });
});
