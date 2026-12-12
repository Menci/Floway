import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  discoverWorkspacePackageDirs,
  discoverWorkspaceTsconfigs,
  discoverWorkspaceVitestConfigs,
} from '../src/workspace.ts';

const tempDirs: string[] = [];

const makeRepo = (workspaceYaml: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'floway-workspace-test-'));
  tempDirs.push(dir);
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), workspaceYaml, 'utf8');
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('workspace discovery', () => {
  it('discovers workspace packages, tsconfigs, and vitest configs from pnpm-workspace.yaml', () => {
    const root = makeRepo('packages:\n- core/* # unindented valid YAML\n- upstreams/*/*\n- tools\n');
    mkdirSync(join(root, 'core/a'), { recursive: true });
    writeFileSync(join(root, 'core/a/package.json'), '{}');
    writeFileSync(join(root, 'core/a/tsconfig.json'), '{}');
    writeFileSync(join(root, 'core/a/tsconfig.scripts.json'), '{}');
    writeFileSync(join(root, 'core/a/vitest.config.ts'), '');
    mkdirSync(join(root, 'upstreams/v/runtime'), { recursive: true });
    writeFileSync(join(root, 'upstreams/v/runtime/package.json'), '{}');
    writeFileSync(join(root, 'upstreams/v/runtime/tsconfig.json'), '{}');
    mkdirSync(join(root, 'tools'), { recursive: true });
    writeFileSync(join(root, 'tools/package.json'), '{}');
    writeFileSync(join(root, 'tsconfig.scripts.json'), '{}');

    expect(discoverWorkspacePackageDirs(root)).toEqual(['core/a', 'tools', 'upstreams/v/runtime']);
    expect(discoverWorkspaceTsconfigs(root)).toEqual([
      './core/a/tsconfig.json',
      './core/a/tsconfig.scripts.json',
      './tsconfig.scripts.json',
      './upstreams/v/runtime/tsconfig.json',
    ]);
    expect(discoverWorkspaceVitestConfigs(root)).toEqual(['core/a/vitest.config.ts']);
  });

  it('throws when a pattern matches zero workspace packages', () => {
    const root = makeRepo('packages:\n  - missing/*\n');
    expect(() => discoverWorkspacePackageDirs(root)).toThrow(/matched no workspace packages/);
  });

  it('rejects negated patterns instead of silently misinterpreting them', () => {
    const root = makeRepo("packages:\n  - core/*\n  - '!core/ignored'\n");
    mkdirSync(join(root, 'core/a'), { recursive: true });
    writeFileSync(join(root, 'core/a/package.json'), '{}');
    expect(() => discoverWorkspacePackageDirs(root)).toThrow(/Negated pnpm-workspace\.yaml pattern/);
  });
});
