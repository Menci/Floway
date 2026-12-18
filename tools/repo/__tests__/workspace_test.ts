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
  it('discovers 1-level and nested domain packages, tsconfigs, and vitest configs without duplicates', () => {
    const root = makeRepo([
      'packages:',
      '- libs/* # unindented valid YAML',
      '- libs/*/*',
      '- libs/a',
      '- gateway/*',
      '- gateway/*/*',
      '- upstreams/*/*',
      '- tools/*',
      '',
    ].join('\n'));
    mkdirSync(join(root, 'libs/a'), { recursive: true });
    writeFileSync(join(root, 'libs/a/package.json'), '{}');
    writeFileSync(join(root, 'libs/a/tsconfig.json'), '{}');
    writeFileSync(join(root, 'libs/a/vitest.config.ts'), '');
    mkdirSync(join(root, 'libs/proxy/shared'), { recursive: true });
    writeFileSync(join(root, 'libs/proxy/shared/package.json'), '{}');
    writeFileSync(join(root, 'libs/proxy/shared/tsconfig.json'), '{}');
    mkdirSync(join(root, 'libs/proxy/runtime'), { recursive: true });
    writeFileSync(join(root, 'libs/proxy/runtime/package.json'), '{}');
    writeFileSync(join(root, 'libs/proxy/runtime/tsconfig.json'), '{}');
    writeFileSync(join(root, 'libs/proxy/runtime/vitest.config.ts'), '');
    mkdirSync(join(root, 'gateway/app'), { recursive: true });
    writeFileSync(join(root, 'gateway/app/package.json'), '{}');
    writeFileSync(join(root, 'gateway/app/tsconfig.json'), '{}');
    mkdirSync(join(root, 'gateway/agent-setup/shared'), { recursive: true });
    writeFileSync(join(root, 'gateway/agent-setup/shared/package.json'), '{}');
    writeFileSync(join(root, 'gateway/agent-setup/shared/tsconfig.json'), '{}');
    mkdirSync(join(root, 'gateway/agent-setup/runtime'), { recursive: true });
    writeFileSync(join(root, 'gateway/agent-setup/runtime/package.json'), '{}');
    writeFileSync(join(root, 'gateway/agent-setup/runtime/tsconfig.json'), '{}');
    writeFileSync(join(root, 'gateway/agent-setup/runtime/tsconfig.scripts.json'), '{}');
    writeFileSync(join(root, 'gateway/agent-setup/runtime/vitest.config.ts'), '');
    writeFileSync(join(root, 'gateway/agent-setup/runtime/vitest.installers.config.ts'), '');
    mkdirSync(join(root, 'upstreams/v/runtime'), { recursive: true });
    writeFileSync(join(root, 'upstreams/v/runtime/package.json'), '{}');
    writeFileSync(join(root, 'upstreams/v/runtime/tsconfig.json'), '{}');
    mkdirSync(join(root, 'tools/repo'), { recursive: true });
    writeFileSync(join(root, 'tools/repo/package.json'), '{}');
    mkdirSync(join(root, 'tools/plugin-sdk'), { recursive: true });
    writeFileSync(join(root, 'tools/plugin-sdk/package.json'), '{}');
    writeFileSync(join(root, 'tsconfig.scripts.json'), '{}');

    expect(discoverWorkspacePackageDirs(root)).toEqual([
      'gateway/agent-setup/runtime',
      'gateway/agent-setup/shared',
      'gateway/app',
      'libs/a',
      'libs/proxy/runtime',
      'libs/proxy/shared',
      'tools/plugin-sdk',
      'tools/repo',
      'upstreams/v/runtime',
    ]);
    expect(discoverWorkspaceTsconfigs(root)).toEqual([
      './gateway/agent-setup/runtime/tsconfig.json',
      './gateway/agent-setup/runtime/tsconfig.scripts.json',
      './gateway/agent-setup/shared/tsconfig.json',
      './gateway/app/tsconfig.json',
      './libs/a/tsconfig.json',
      './libs/proxy/runtime/tsconfig.json',
      './libs/proxy/shared/tsconfig.json',
      './tsconfig.scripts.json',
      './upstreams/v/runtime/tsconfig.json',
    ]);
    expect(discoverWorkspaceVitestConfigs(root)).toEqual([
      'gateway/agent-setup/runtime/vitest.config.ts',
      'gateway/agent-setup/runtime/vitest.installers.config.ts',
      'libs/a/vitest.config.ts',
      'libs/proxy/runtime/vitest.config.ts',
    ]);
  });

  it('discovers the repository workspace layout including nested domain packages', () => {
    const dirs = discoverWorkspacePackageDirs();
    expect(new Set(dirs).size).toBe(dirs.length);
    expect(dirs).toEqual(expect.arrayContaining([
      'libs/http',
      'libs/protocols',
      'libs/proxy/shared',
      'libs/proxy/runtime',
      'libs/test-utils',
      'gateway/app',
      'gateway/agent-setup/shared',
      'gateway/agent-setup/runtime',
      'upstreams/core/shared',
      'upstreams/core/runtime',
      'web/app',
      'platforms/cloudflare',
      'platforms/node',
      'tools/plugin-sdk',
      'tools/repo',
    ]));
    expect(dirs).not.toContain('libs/proxy');
    expect(dirs).not.toContain('gateway/agent-setup');
    expect(dirs).not.toContain('upstreams/core');
    expect(dirs).not.toContain('tools');
    for (const parent of dirs) {
      for (const child of dirs) {
        if (parent !== child) expect(child.startsWith(`${parent}/`)).toBe(false);
      }
    }

    const tsconfigs = discoverWorkspaceTsconfigs();
    expect(tsconfigs).toContain('./libs/proxy/shared/tsconfig.json');
    expect(tsconfigs).toContain('./gateway/agent-setup/runtime/tsconfig.scripts.json');
    expect(tsconfigs).toContain('./tools/repo/tsconfig.json');
    expect(tsconfigs).toContain('./tools/plugin-sdk/tsconfig.json');

    const vitests = discoverWorkspaceVitestConfigs();
    expect(vitests).toContain('libs/proxy/runtime/vitest.config.ts');
    expect(vitests).toContain('gateway/agent-setup/runtime/vitest.installers.config.ts');
    expect(vitests).toContain('tools/repo/vitest.config.ts');
    expect(vitests).toContain('tools/plugin-sdk/vitest.config.ts');
  });

  it('throws when a pattern matches zero workspace packages', () => {
    const root = makeRepo('packages:\n  - missing/*\n');
    expect(() => discoverWorkspacePackageDirs(root)).toThrow(/matched no workspace packages/);
  });

  it('rejects negated patterns instead of silently misinterpreting them', () => {
    const root = makeRepo("packages:\n  - libs/*\n  - '!libs/ignored'\n");
    mkdirSync(join(root, 'libs/a'), { recursive: true });
    writeFileSync(join(root, 'libs/a/package.json'), '{}');
    expect(() => discoverWorkspacePackageDirs(root)).toThrow(/Negated pnpm-workspace\.yaml pattern/);
  });
});
