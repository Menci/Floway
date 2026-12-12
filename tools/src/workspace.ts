import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

// Parses the top-level `packages:` sequence from `pnpm-workspace.yaml` without
// external YAML runtime dependencies so root configs (`eslint.config.ts`,
// `vitest.config.ts`) stay lightweight to load.
const readWorkspacePatterns = (repoRoot: string): string[] => {
  const raw = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
  const lines = raw.split(/\r?\n/);
  const patterns: string[] = [];
  let inPackages = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      if (trimmed === 'packages:') {
        inPackages = true;
        continue;
      }
      if (inPackages) break;
      continue;
    }
    if (!inPackages) continue;
    const match = /^\s*-\s*['"]?([^'"#\s]+)['"]?/.exec(line);
    if (match?.[1]) patterns.push(match[1].replace(/\/+$/, ''));
  }

  if (patterns.length === 0) {
    throw new Error('pnpm-workspace.yaml declares no workspace package patterns.');
  }
  return patterns;
};

const expandPattern = (repoRoot: string, segments: readonly string[], currentRel: string, out: Set<string>): void => {
  if (segments.length === 0) {
    const abs = join(repoRoot, currentRel);
    if (existsSync(join(abs, 'package.json'))) out.add(currentRel);
    return;
  }

  const [head, ...rest] = segments;
  if (head === '*') {
    const abs = join(repoRoot, currentRel);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      expandPattern(repoRoot, rest, currentRel ? `${currentRel}/${entry.name}` : entry.name, out);
    }
    return;
  }

  const nextRel = currentRel ? `${currentRel}/${head}` : head!;
  if (existsSync(join(repoRoot, nextRel))) {
    expandPattern(repoRoot, rest, nextRel, out);
  }
};

export const discoverWorkspacePackageDirs = (repoRoot: string = DEFAULT_REPO_ROOT): string[] => {
  const found = new Set<string>();
  for (const pattern of readWorkspacePatterns(repoRoot)) {
    expandPattern(repoRoot, pattern.split('/'), '', found);
  }
  return [...found].sort();
};

export const discoverWorkspaceRoots = (repoRoot: string = DEFAULT_REPO_ROOT): string[] => {
  const roots = new Set<string>();
  for (const pattern of readWorkspacePatterns(repoRoot)) {
    const root = pattern.split('/')[0];
    if (root && root !== '*') roots.add(root);
  }
  return [...roots].sort();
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
