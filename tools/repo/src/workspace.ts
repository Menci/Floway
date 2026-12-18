import { existsSync, globSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseYaml } from 'yaml';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

const readWorkspacePatterns = (repoRoot: string): string[] => {
  const raw = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
  const parsed = parseYaml(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { packages?: unknown }).packages)) {
    throw new Error('pnpm-workspace.yaml must declare a `packages` sequence.');
  }

  const patterns: string[] = [];
  for (const entry of (parsed as { packages: unknown[] }).packages) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error(`Invalid workspace package entry in pnpm-workspace.yaml: ${JSON.stringify(entry)}`);
    }
    const normalized = entry.trim().replace(/\/+$/, '');
    if (normalized.startsWith('!')) {
      throw new Error(`Negated pnpm-workspace.yaml pattern is unsupported by workspace discovery: ${normalized}`);
    }
    patterns.push(normalized);
  }

  if (patterns.length === 0) {
    throw new Error('pnpm-workspace.yaml declares no workspace package patterns.');
  }
  return patterns;
};

export const discoverWorkspacePackageDirs = (repoRoot: string = DEFAULT_REPO_ROOT): string[] => {
  const found = new Set<string>();
  for (const pattern of readWorkspacePatterns(repoRoot)) {
    const matches = globSync(pattern, { cwd: repoRoot })
      .map(match => match.replaceAll('\\', '/').replace(/\/+$/, ''))
      .filter(rel => {
        const abs = join(repoRoot, rel);
        return existsSync(join(abs, 'package.json')) && statSync(abs).isDirectory();
      });
    if (matches.length === 0) {
      throw new Error(`pnpm-workspace.yaml pattern "${pattern}" matched no workspace packages under ${repoRoot}`);
    }
    for (const rel of matches) found.add(rel);
  }
  return [...found].sort();
};

export const discoverWorkspaceTsconfigs = (repoRoot: string = DEFAULT_REPO_ROOT): string[] => {
  const configs: string[] = [];
  if (existsSync(join(repoRoot, 'tsconfig.scripts.json'))) {
    configs.push('./tsconfig.scripts.json');
  }
  for (const dir of discoverWorkspacePackageDirs(repoRoot)) {
    const abs = join(repoRoot, dir);
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (entry.isFile() && /^tsconfig(?:\.[^.]+)?\.json$/.test(entry.name)) {
        configs.push(`./${dir}/${entry.name}`);
      }
    }
  }
  return configs.sort();
};

export const discoverWorkspaceVitestConfigs = (repoRoot: string = DEFAULT_REPO_ROOT): string[] => {
  const configs: string[] = [];
  for (const dir of discoverWorkspacePackageDirs(repoRoot)) {
    const abs = join(repoRoot, dir);
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (entry.isFile() && /^vitest(?:\.[^.]+)?\.config\.ts$/.test(entry.name)) {
        configs.push(`${dir}/${entry.name}`);
      }
    }
  }
  return configs.sort();
};
