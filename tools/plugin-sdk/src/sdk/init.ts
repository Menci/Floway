import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { resolveSdkPackageRoot } from './sdk-root.ts';
import {
  formatNamespacedContributionId,
  isOwnedNamespacedContributionId,
  parseOwnedContributionSlug,
  PLUGIN_CONTRIBUTION_SLUG_PATTERN,
  PLUGIN_ID_PATTERN,
  pluginUpstreamContributionSchema,
} from '@floway-dev/gateway-plugins-shared';

const SDK_ROOT = resolveSdkPackageRoot();
const TEMPLATE_DIR = resolve(SDK_ROOT, 'templates/upstream-basic');
const SKILL_MD_PATH = resolve(SDK_ROOT, 'SKILL.md');

const DEFAULT_FLOWAY_URL = 'http://127.0.0.1:8788';
const SAFE_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;
const NON_PATH_DEPENDENCY_SCHEME_PATTERN = /^(?:file|workspace|npm|catalog|link|portal|patch|git|git\+https|git\+ssh|github|https?):/i;
const SDK_TARBALL_FILENAME_PATTERN = /^floway-plugin-sdk-.*\.tgz$/;

const TEMPLATE_FILES: readonly string[] = [
  '.env.example',
  '.gitignore',
  'AGENTS.md',
  'package.json',
  'tsconfig.json',
  'floway.plugin.ts',
  'src/server/index.ts',
  'src/web/index.tsx',
  'src/web/locales/en.ts',
  'src/web/locales/zh-Hans.ts',
];

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const toPosixPath = (value: string): string => value.replaceAll('\\', '/');

const toSlug = (raw: string): string => {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'my-upstream';
};

const toTitleCase = (slug: string): string =>
  slug
    .split(/[-_.]+/)
    .filter(Boolean)
    .map(part => `${part[0]!.toUpperCase()}${part.slice(1)}`)
    .join(' ');

const toPascalIdentifier = (slug: string): string => {
  const pascal = slug
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map(part => `${part[0]!.toUpperCase()}${part.slice(1)}`)
    .join('');
  return /^[0-9]/.test(pascal) ? `Upstream${pascal}` : pascal;
};

const toTsStringLiteral = (value: string): string => {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  return `'${escaped}'`;
};

const validateVersion = (version: string): string => {
  if (!SAFE_VERSION_PATTERN.test(version) || version.includes('..')) {
    throw new Error(
      `Invalid version "${version}". Expected a non-empty version using only letters, digits, ".", "_", "+", or "-".`,
    );
  }
  return version;
};

const resolveFlowayUrl = (explicitUrl?: string): string => {
  const envUrl = process.env.FLOWAY_URL?.trim();
  const raw = explicitUrl !== undefined
    ? explicitUrl.trim()
    : (envUrl !== undefined && envUrl.length > 0 ? envUrl : DEFAULT_FLOWAY_URL);

  if (raw.length === 0 || /[\r\n]/.test(raw)) {
    throw new Error(`Invalid Floway URL "${explicitUrl ?? raw}". Expected an http:// or https:// URL.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid Floway URL "${raw}". Expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid Floway URL "${raw}". Expected an http:// or https:// URL.`);
  }
  return raw;
};

const looksLikeFilePath = (spec: string): boolean =>
  spec.startsWith('.')
  || spec.startsWith('/')
  || /^[A-Za-z]:[\\/]/.test(spec)
  || spec.includes('/')
  || spec.includes('\\')
  || spec.endsWith('.tgz')
  || spec.endsWith('.tar.gz');

const formatRelativeFileSpec = (relPath: string): string => {
  const posix = toPosixPath(relPath);
  if (posix.startsWith('../') || posix.startsWith('/')) {
    return `file:${posix}`;
  }
  const stripped = posix.startsWith('./') ? posix.slice(2) : posix;
  return `file:./${stripped}`;
};

const normalizeSdkDependencySpec = (rawSpec: string, absTargetDir: string): string => {
  const trimmed = rawSpec.trim();
  if (trimmed.length === 0) {
    throw new Error('Option --sdk-tarball must be a non-empty file path or dependency specifier.');
  }
  if (NON_PATH_DEPENDENCY_SCHEME_PATTERN.test(trimmed) || !looksLikeFilePath(trimmed)) {
    return trimmed;
  }

  if (isAbsolute(trimmed)) {
    const rel = relative(absTargetDir, trimmed);
    if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) {
      return formatRelativeFileSpec(rel);
    }
    return `file:${toPosixPath(trimmed)}`;
  }

  const resolvedFromTarget = resolve(absTargetDir, trimmed);
  if (existsSync(resolvedFromTarget)) {
    return formatRelativeFileSpec(relative(absTargetDir, resolvedFromTarget));
  }
  const resolvedFromCwd = resolve(trimmed);
  if (existsSync(resolvedFromCwd)) {
    return formatRelativeFileSpec(relative(absTargetDir, resolvedFromCwd));
  }
  return formatRelativeFileSpec(trimmed);
};

const findBundledSdkTarball = (absTargetDir: string): string | null => {
  const flowayDir = join(absTargetDir, '.floway');
  if (!existsSync(flowayDir)) return null;
  const matches = readdirSync(flowayDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && SDK_TARBALL_FILENAME_PATTERN.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => compareCodeUnits(b, a));
  return matches.length > 0 ? `file:./.floway/${matches[0]!}` : null;
};

const readExistingPackageSdkSpec = (absTargetDir: string): string | null => {
  const pkgPath = join(absTargetDir, 'package.json');
  if (!existsSync(pkgPath)) return null;
  const raw = readFileSync(pkgPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const pkg = parsed as {
    readonly devDependencies?: Record<string, unknown>;
    readonly dependencies?: Record<string, unknown>;
  };
  const candidate = pkg.devDependencies?.['@floway-dev/plugin-sdk']
    ?? pkg.dependencies?.['@floway-dev/plugin-sdk'];
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null;
};

const resolveSdkDependencySpec = (absTargetDir: string, explicitSpec?: string): string => {
  if (explicitSpec !== undefined) {
    return normalizeSdkDependencySpec(explicitSpec, absTargetDir);
  }
  return findBundledSdkTarball(absTargetDir) ?? readExistingPackageSdkSpec(absTargetDir) ?? 'latest';
};

const renderTemplate = (content: string, vars: Readonly<Record<string, string>>): string =>
  content.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, key: string) => {
    if (!Object.hasOwn(vars, key)) {
      throw new Error(`Unknown template placeholder "{{${key}}}"`);
    }
    return vars[key]!;
  });

export interface InitPluginOptions {
  readonly id?: string;
  readonly name?: string;
  readonly version?: string;
  readonly kind?: string;
  readonly displayName?: string;
  readonly url?: string;
  readonly sdkTarball?: string;
  readonly force?: boolean;
}

export interface InitPluginResult {
  readonly targetDir: string;
  readonly pluginId: string;
  readonly upstreamKind: string;
  readonly displayName: string;
  readonly createdFiles: readonly string[];
}

const resolveScaffoldUpstreamKind = (
  pluginId: string,
  derivedSlug: string,
  explicitKind?: string,
): { readonly upstreamKind: string; readonly kindSlug: string } => {
  if (explicitKind === undefined) {
    return {
      upstreamKind: formatNamespacedContributionId(pluginId, derivedSlug),
      kindSlug: derivedSlug,
    };
  }
  if (explicitKind.includes(':')) {
    const slug = parseOwnedContributionSlug(pluginId, explicitKind);
    if (slug === null) {
      throw new Error(
        `Invalid upstream kind "${explicitKind}" for plugin "${pluginId}". Expected "${pluginId}:<slug>" where <slug> matches ${PLUGIN_CONTRIBUTION_SLUG_PATTERN}.`,
      );
    }
    return { upstreamKind: explicitKind, kindSlug: slug };
  }
  if (!PLUGIN_CONTRIBUTION_SLUG_PATTERN.test(explicitKind)) {
    throw new Error(
      `Invalid upstream kind slug "${explicitKind}". Expected lowercase slug matching ${PLUGIN_CONTRIBUTION_SLUG_PATTERN}.`,
    );
  }
  return {
    upstreamKind: formatNamespacedContributionId(pluginId, explicitKind),
    kindSlug: explicitKind,
  };
};

export const initPluginProject = (
  targetDir: string,
  options: InitPluginOptions = {},
): InitPluginResult => {
  const absTargetDir = resolve(targetDir);
  const derivedSlug = toSlug(basename(absTargetDir));
  const pluginId = options.id ?? derivedSlug;
  if (!PLUGIN_ID_PATTERN.test(pluginId)) {
    throw new Error(`Invalid plugin id "${pluginId}". Must match ${PLUGIN_ID_PATTERN}.`);
  }
  const { upstreamKind, kindSlug } = resolveScaffoldUpstreamKind(pluginId, derivedSlug, options.kind);
  const displayName = options.displayName ?? toTitleCase(kindSlug);
  const pluginName = options.name ?? `${displayName} Upstream Plugin`;
  const version = validateVersion(options.version ?? '0.1.0');
  const flowayUrl = resolveFlowayUrl(options.url);
  const packageName = toSlug(pluginId);

  if (!isOwnedNamespacedContributionId(pluginId, upstreamKind)) {
    throw new Error(`Invalid upstream kind "${upstreamKind}" for plugin "${pluginId}".`);
  }
  pluginUpstreamContributionSchema.parse({ kind: upstreamKind, displayName });
  const pascalKind = toPascalIdentifier(kindSlug);
  const sdkDependencySpec = resolveSdkDependencySpec(absTargetDir, options.sdkTarball);

  const vars: Record<string, string> = {
    descriptionTs: toTsStringLiteral(`${displayName} upstream provider`),
    displayNameTs: toTsStringLiteral(displayName),
    enDescriptionTs: toTsStringLiteral(`${displayName} custom upstream plugin`),
    packageNameJson: JSON.stringify(packageName),
    pascalKind,
    pluginIdTs: toTsStringLiteral(pluginId),
    pluginName,
    pluginNameTs: toTsStringLiteral(pluginName),
    sdkSpecJson: JSON.stringify(sdkDependencySpec),
    upstreamKind,
    upstreamKindTs: toTsStringLiteral(upstreamKind),
    versionJson: JSON.stringify(version),
    versionTs: toTsStringLiteral(version),
    zhDescriptionTs: toTsStringLiteral(`${displayName} 自定义上游插件`),
  };

  const outputs: Array<{ readonly relPath: string; readonly content: string }> = [];
  if (!existsSync(join(absTargetDir, '.env'))) {
    outputs.push({
      relPath: '.env',
      content: `FLOWAY_URL=${flowayUrl}\nFLOWAY_ADMIN_KEY=\n`,
    });
  }
  for (const relPath of TEMPLATE_FILES) {
    const raw = readFileSync(join(TEMPLATE_DIR, `${relPath}.tmpl`), 'utf8');
    outputs.push({ relPath, content: renderTemplate(raw, vars) });
  }
  outputs.push({
    relPath: '.agents/skills/floway-plugin/SKILL.md',
    content: readFileSync(SKILL_MD_PATH, 'utf8'),
  });

  if (!options.force) {
    const conflicts = outputs
      .map(item => item.relPath)
      .filter(relPath => existsSync(join(absTargetDir, relPath)));
    if (conflicts.length > 0) {
      throw new Error(
        `Refusing to overwrite existing files in ${absTargetDir}: ${conflicts.join(', ')}. Pass --force to overwrite.`,
      );
    }
  }

  mkdirSync(absTargetDir, { recursive: true });
  const createdFiles: string[] = [];

  for (const { relPath, content } of outputs) {
    const absPath = join(absTargetDir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
    createdFiles.push(relPath);
  }

  return {
    targetDir: absTargetDir,
    pluginId,
    upstreamKind,
    displayName,
    createdFiles: createdFiles.sort(compareCodeUnits),
  };
};
