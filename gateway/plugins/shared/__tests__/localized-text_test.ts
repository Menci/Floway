import { describe, expect, test } from 'vitest';

import {
  pluginLocalizedTextSchema,
  resolvePluginLocalizedText,
  type PluginLocalizedText,
} from '../src/index.ts';

describe('pluginLocalizedTextSchema', () => {
  test('accepts trimmed non-empty strings and BCP-47 localized maps with a required en entry', () => {
    expect(pluginLocalizedTextSchema.parse('  Acme AI  ')).toBe('Acme AI');
    expect(pluginLocalizedTextSchema.parse({
      en: '  Acme Provider  ',
      'zh-Hans': '  Acme 服务商  ',
      'pt-BR': 'Provedor Acme',
      'es-419': 'Proveedor Acme',
      'yue-Hant-HK': 'Acme 供應商',
    })).toEqual({
      en: 'Acme Provider',
      'zh-Hans': 'Acme 服务商',
      'pt-BR': 'Provedor Acme',
      'es-419': 'Proveedor Acme',
      'yue-Hant-HK': 'Acme 供應商',
    });
  });

  test('rejects blank strings, non-objects, missing en, invalid/prototype locale keys, blank/non-string values, and case-colliding keys', () => {
    const invalidInputs: unknown[] = [
      '   ',
      null,
      123,
      ['Acme'],
      { EN: 'Wrong Case En' },
      { en: 'Acme', 'zh-Hans': '   ' },
      { en: 'Acme', 'zh-Hans': 42 },
      { en: 'Acme', en_US: 'Underscore' },
      { en: 'Acme', 'zh-Hans': '简体', 'zh-hans': '重复' },
    ];

    for (const input of invalidInputs) {
      expect(() => pluginLocalizedTextSchema.parse(input), `expected reject for ${JSON.stringify(input)}`).toThrow();
    }

    // Zod v4's `z.record` silently skips `__proto__` keys; verify raw JSON `__proto__` is rejected.
    const withProto = JSON.parse('{"en":"Acme","__proto__":"bad"}') as unknown;
    expect(() => pluginLocalizedTextSchema.parse(withProto)).toThrow();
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
