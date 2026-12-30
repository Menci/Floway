const PLUGIN_LOCALE_KEY_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export type PluginLocalizedTextMap = {
  readonly en: string;
  readonly 'zh-Hans'?: string;
  readonly [locale: string]: string | undefined;
};

export type PluginLocalizedText = string | PluginLocalizedTextMap;

export interface PluginLocalizedTextIssue {
  readonly path: readonly string[];
  readonly message: string;
}

export type ParsePluginLocalizedTextResult =
  | { readonly ok: true; readonly value: PluginLocalizedText }
  | { readonly ok: false; readonly issues: readonly PluginLocalizedTextIssue[] };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parsePluginLocalizedText = (raw: unknown): ParsePluginLocalizedTextResult => {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        issues: [{ path: [], message: 'Localized text must be a non-empty string' }],
      };
    }
    return { ok: true, value: trimmed };
  }

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [{
        path: [],
        message: 'Localized text must be a non-empty string or a map of BCP-47 locale tags to non-empty strings including "en"',
      }],
    };
  }

  const issues: PluginLocalizedTextIssue[] = [];
  const result: Record<string, string> = {};
  const seenLower = new Set<string>();
  let enValue: string | undefined;

  for (const [key, value] of Object.entries(raw)) {
    if (!PLUGIN_LOCALE_KEY_PATTERN.test(key)) {
      issues.push({
        path: [key],
        message: `Invalid locale key "${key}"; expected a BCP-47 language tag (for example, "en" or "zh-Hans")`,
      });
      continue;
    }

    const lower = key.toLowerCase();
    if (seenLower.has(lower)) {
      issues.push({
        path: [key],
        message: `Duplicate locale key "${key}" differing only in case`,
      });
      continue;
    }
    seenLower.add(lower);

    if (typeof value !== 'string' || value.trim().length === 0) {
      issues.push({
        path: [key],
        message: `Localized text for "${key}" must be a non-empty string`,
      });
      continue;
    }

    const trimmed = value.trim();
    result[key] = trimmed;
    if (key === 'en') enValue = trimmed;
  }

  if (enValue === undefined) {
    issues.push({
      path: ['en'],
      message: 'Localized text map must include a non-empty "en" entry',
    });
    return { ok: false, issues };
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return { ok: true, value: { ...result, en: enValue } };
};

const lookupOwnLocale = (map: PluginLocalizedTextMap, tag: string): string | undefined => {
  if (Object.hasOwn(map, tag)) return map[tag];
  const lower = tag.toLowerCase();
  for (const [key, entry] of Object.entries(map)) {
    if (key.toLowerCase() === lower) return entry;
  }
  return undefined;
};

export const resolvePluginLocalizedText = (
  value: PluginLocalizedText,
  language: string,
): string => {
  if (typeof value === 'string') return value;

  const parts = language.trim().replaceAll('_', '-').split('-').filter(Boolean);
  for (let len = parts.length; len >= 1; len -= 1) {
    const matched = lookupOwnLocale(value, parts.slice(0, len).join('-'));
    if (matched !== undefined) return matched;
  }
  // Mirror Floway's Chinese locale normalization so tags like `zh-CN` or `zh`
  // match a manifest's canonical `zh-Hans` entry before falling back to `en`.
  if (parts[0]?.toLowerCase() === 'zh') {
    const zhHans = lookupOwnLocale(value, 'zh-Hans');
    if (zhHans !== undefined) return zhHans;
  }

  return value.en;
};
