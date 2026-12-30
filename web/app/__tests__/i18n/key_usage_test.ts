import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { isTargetProtocolOptionId } from '../../src/components/upstream-editor/options-visibility';
import en from '../../src/i18n/locales/en';
import { upstreamWebRegistry } from '../../src/upstreams';
import { CLIENT_SETTINGS_OVERRIDE_SCOPES } from '@floway-dev/gateway-contracts';
import { BILLING_METRICS } from '@floway-dev/pricing';
import {
  MODEL_KINDS,
  UPSTREAM_OPTION_GROUPS,
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
} from '@floway-dev/upstream-shared';
import { isPlural, leafKeys, pluralBase } from '@floway-dev/web-i18n/testing';

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REPO_ROOT = resolve(WEB_ROOT, '..');
const UPSTREAMS_ROOT = join(REPO_ROOT, 'upstreams');

const isLocalesDir = (dir: string): boolean =>
  dir.endsWith('/locales') || dir.endsWith('\\locales');

const sourceFilesIn = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return isLocalesDir(path) ? [] : sourceFilesIn(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });

const sourceFiles = (): string[] => [
  ...readdirSync(WEB_ROOT, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory()) return [];
    const srcDir = join(WEB_ROOT, entry.name, 'src');
    return readdirSync(join(WEB_ROOT, entry.name)).includes('src') ? sourceFilesIn(srcDir) : [];
  }),
  ...readdirSync(UPSTREAMS_ROOT, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory()) return [];
    const webDir = join(UPSTREAMS_ROOT, entry.name, 'web');
    if (!readdirSync(join(UPSTREAMS_ROOT, entry.name)).includes('web')) return [];
    const srcDir = join(webDir, 'src');
    return readdirSync(webDir).includes('src') ? sourceFilesIn(srcDir) : [];
  }),
];

// A key reaches i18next three ways: `t('a.b')`, `<Trans i18nKey="a.b">`, and a
// literal sitting behind a ternary inside either. Anchoring on `t(` alone
// matched only the first, which silently exempted every `<Trans>` in the app --
// that is how three live keys came to be deleted as orphans.
//
// So a key is recognised by its own shape instead of by its call site: a quoted
// string whose first segment is one of the top-level namespaces below is a
// translation key wherever it appears. That reads consts and lookup tables too,
// and cannot match an unrelated string like 'windows' the way a loose scan
// forward from `t(` could.
//
// A template key (`t(`a.b.${x}`)`) resolves from a value this test cannot know
// and stays out of scope; the resources suite still guarantees both locales
// agree on whatever exists.
const NAMESPACES = Object.keys(en.translation);
const LITERAL_KEY = new RegExp(`['"\`]((?:${NAMESPACES.join('|')})\\.[a-zA-Z][a-zA-Z0-9_.-]*)['"\`]`, 'g');

// The reverse direction needs a wider net than `t(...)`. A key reaches the
// call site through whatever the source does with it -- held in a const, in a
// table of presets, in a `labelKey` field -- so any string literal spelling a
// key counts as a use. Template keys contribute their literal prefix, and
// everything defined under it is reachable.
//
// A key is also cleared when a key-shaped literal is a proper prefix of it,
// because a call site is free to append: `t(`${prefix}Disable`)` names the key
// in two pieces, and only the first is in the source.
//
// The net is deliberately loose: it under-reports, and that is the safe
// direction for a test whose failure means "delete this". A key it wrongly
// clears stays in the file; a key it wrongly accuses would fail a build over a
// string that is genuinely in use.
const ANY_STRING = /['"`]([a-zA-Z][a-zA-Z0-9_.-]*)['"`]/g;

// A template key is recognised by its own shape -- rooted in a namespace, like
// `LITERAL_KEY` -- rather than by sitting at a `t(` or `i18nKey=`. The call
// site is free to build the key first and hand it over later, which is how
// `proxies.validation.timeout.${error}`, assigned to a field of a
// validation result, came to be accused of orphaning both strings under it.
const TEMPLATE_KEY_PREFIX = new RegExp(`\`((?:${NAMESPACES.join('|')})\\.(?:[a-zA-Z0-9_.-]*\\.)?)\\$\\{`, 'g');

// Both scans are evidence about call sites, so both must read code only. A
// comment is prose: a word quoted in a sentence is not a translation key.
// Tokenizing the file rather than regexing it is also what keeps
// a quote inside a comment, or a delimiter inside a string, from being read as
// the other kind of thing.
const STRING_OR_COMMENT = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;

const withoutComments = (source: string) =>
  source.replace(STRING_OR_COMMENT, token => (token.startsWith('//') || token.startsWith('/*') ? ' ' : token));

// A literal clears a longer key only when the literal is itself shaped like a
// key -- rooted in a namespace, carrying a separator. Without that test any
// literal at all could clear one, and the old one-word literals (`common`,
// `auth`, `provider`, `app`, and a bare `d`) between them cleared 1044 of the 1063
// defined keys: the suite reported no orphans because it had no way to report
// one.
const KEY_STEM = new RegExp(`^(?:${NAMESPACES.join('|')})\\.`);

describe('translation key usage', () => {
  const defined = new Set(leafKeys(en.translation));
  const pluralBases = new Set([...defined].filter(isPlural).map(pluralBase));
  const resolves = (key: string) => defined.has(key) || pluralBases.has(key);

  it('has a string behind every literal key the web app asks for', () => {
    const unresolved: string[] = [];
    for (const file of sourceFiles()) {
      const source = withoutComments(readFileSync(file, 'utf8'));
      for (const [, key] of source.matchAll(LITERAL_KEY)) {
        // A literal that names no leaf but prefixes one is a stem the call site
        // completes -- `t(`${prefix}Disable`)` passes the stem and appends.
        if (resolves(key) || [...defined].some(leaf => leaf.startsWith(`${key}.`) || leaf.startsWith(key))) continue;
        unresolved.push(`${key} (${file.slice(REPO_ROOT.length + 1)})`);
      }
    }
    // An unresolved key renders as the key itself, which reads as a broken
    // label rather than as an error, so nothing else catches this.
    expect(unresolved).toEqual([]);
  });

  it('has a consumer for every string it defines', () => {
    const used = new Set<string>();
    const templatePrefixes = new Set<string>();
    for (const file of sourceFiles()) {
      const source = withoutComments(readFileSync(file, 'utf8'));
      for (const [, key] of source.matchAll(ANY_STRING)) used.add(key);
      for (const [, prefix] of source.matchAll(TEMPLATE_KEY_PREFIX)) templatePrefixes.add(prefix);
    }
    const orphaned = [...defined].filter(key => {
      if (used.has(key) || used.has(pluralBase(key))) return false;
      if ([...templatePrefixes].some(prefix => key.startsWith(prefix))) return false;
      return ![...used].some(literal =>
        KEY_STEM.test(literal) && literal.length < key.length && key.startsWith(literal));
    });
    // A string nothing asks for is invisible: it survives every rename and
    // every deletion of the surface it belonged to, and both locales keep
    // translating it. Freezing a button's label left fourteen of these behind
    // in one afternoon, and the parity suite only caught the one that had
    // drifted between the two files.
    expect(orphaned).toEqual([]);
  });

  // A template key (`t(`a.b.${x}`)`) is unresolvable from the source in
  // general, but where `x` ranges over a shared enum or registry the whole
  // family is knowable — and those sets grow whenever a registered upstream
  // kind, model kind, billing metric, or upstream option is added.
  it.each([
    ['models.aliases.kind', MODEL_KINDS],
    ['models.editor.pricingMetrics', BILLING_METRICS],
    ['upstreams.editor.options.groups', UPSTREAM_OPTION_GROUPS],
    ['upstreams.editor.options.entries', UPSTREAM_OPTION_IDS.flatMap(id => {
      const spec = UPSTREAM_OPTION_SPECS[id];
      const scopedFields = isTargetProtocolOptionId(id)
        ? [`${id}.description.upstream`, `${id}.description.model`, `${id}.details.upstream`, `${id}.details.model`]
        : id === 'minMaxTokens'
          ? [`${id}.description`, `${id}.details.upstream`, `${id}.details.model`]
          : [`${id}.description`, `${id}.details`];
      return [
        `${id}.label`,
        ...scopedFields,
        ...(spec.kind === 'enum' ? spec.values.map(choice => `${id}.values.${choice}`) : spec.kind === 'presetOrString' ? spec.presets.map(choice => `${id}.values.${choice}`) : []),
      ];
    })],
    ['upstreamVendors', upstreamWebRegistry.kinds().flatMap(kind => [`${kind}.kind.label`, `${kind}.kind.description`])],
    // The badge's own union. Reached only as `i18nKey={`…badges.${badge.limit}`}`,
    // so no literal spells these and neither direction of the scan above can see
    // them -- deleting all three once passed every check and shipped three raw
    // keys into the badge row.
    ['models.badges', ['context', 'prompt', 'output']],
    ['settings.client.scopesInfo.entries', CLIENT_SETTINGS_OVERRIDE_SCOPES],
  ])('covers every member of the enum behind %s.*', (prefix, members) => {
    expect([...members].filter(member => !resolves(`${prefix}.${member}`))).toEqual([]);
  });
});
