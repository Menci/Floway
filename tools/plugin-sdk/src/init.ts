import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PLUGIN_ID_PATTERN,
  pluginUpstreamContributionSchema,
} from '@floway-dev/gateway-plugins-shared';

const SDK_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TEMPLATE_DIR = resolve(SDK_ROOT, 'templates/upstream-basic');
const SKILL_MD_PATH = resolve(SDK_ROOT, 'SKILL.md');

const TEMPLATE_MAPPINGS: readonly (readonly [templateRel: string, outputRel: string])[] = [
  ['.env.example.tmpl', '.env'],
  ['.env.example.tmpl', '.env.example'],
  ['.gitignore.tmpl', '.gitignore'],
  ['AGENTS.md.tmpl', 'AGENTS.md'],
  ['package.json.tmpl', 'package.json'],
  ['tsconfig.json.tmpl', 'tsconfig.json'],
  ['floway.plugin.ts.tmpl', 'floway.plugin.ts'],
  ['src/server/index.ts.tmpl', 'src/server/index.ts'],
  ['src/web/index.tsx.tmpl', 'src/web/index.tsx'],
  ['src/web/locales/en.ts.tmpl', 'src/web/locales/en.ts'],
  ['src/web/locales/zh-Hans.ts.tmpl', 'src/web/locales/zh-Hans.ts'],
];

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

export const initPluginProject = (
  targetDir: string,
  options: InitPluginOptions = {},
): InitPluginResult => {
  const absTargetDir = resolve(targetDir);
  const derivedSlug = toSlug(basename(absTargetDir));
  const upstreamKind = options.kind ?? derivedSlug;
  const pluginId = options.id ?? derivedSlug;
  const displayName = options.displayName ?? toTitleCase(upstreamKind);
  const pluginName = options.name ?? `${displayName} Upstream Plugin`;
  const version = options.version ?? '0.1.0';
  const packageName = toSlug(pluginId);

  if (!PLUGIN_ID_PATTERN.test(pluginId)) {
    throw new Error(`Invalid plugin id "${pluginId}". Must match ${PLUGIN_ID_PATTERN}.`);
  }
  pluginUpstreamContributionSchema.parse({ kind: upstreamKind, displayName });
  const pascalKind = toPascalIdentifier(upstreamKind);

  const rawSdkTarball = options.sdkTarball?.trim();
  const sdkDependency = rawSdkTarball && rawSdkTarball.length > 0
    ? (/^(?:file:|https?:\/\/)/.test(rawSdkTarball) ? rawSdkTarball : `file:${rawSdkTarball}`)
    : 'file:./.floway/floway-plugin-sdk.tgz';

  const vars: Record<string, string> = {
    displayName,
    packageName,
    pascalKind,
    pluginId,
    pluginName,
    sdkDependency,
    upstreamKind,
    version,
  };

  const outputs: Array<{ readonly relPath: string; readonly content: string }> = [];
  for (const [templateRel, outputRel] of TEMPLATE_MAPPINGS) {
    const raw = readFileSync(join(TEMPLATE_DIR, templateRel), 'utf8');
    outputs.push({ relPath: outputRel, content: renderTemplate(raw, vars) });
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
    createdFiles: createdFiles.sort(),
  };
};
