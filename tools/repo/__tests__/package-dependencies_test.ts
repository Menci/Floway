import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { discoverWorkspacePackageDirs } from '../src/workspace.ts';
import { auditWorkspaceDependencies } from './package-dependencies.ts';

const tempDirs: string[] = [];

const createSyntheticWorkspace = (
  packages: Record<string, { manifest: Record<string, unknown>; files?: Record<string, string> }>,
): string => {
  const root = mkdtempSync(join(tmpdir(), 'floway-pkg-deps-test-'));
  tempDirs.push(root);

  const packageDirs = Object.keys(packages).sort();
  writeFileSync(
    join(root, 'pnpm-workspace.yaml'),
    `packages:\n${packageDirs.map(dir => `  - ${dir}`).join('\n')}\n`,
    'utf8',
  );

  for (const [pkgDir, spec] of Object.entries(packages)) {
    const absPkgDir = join(root, pkgDir);
    mkdirSync(absPkgDir, { recursive: true });
    writeFileSync(join(absPkgDir, 'package.json'), JSON.stringify(spec.manifest, null, 2), 'utf8');
    for (const [relFile, content] of Object.entries(spec.files ?? {})) {
      const absFile = join(absPkgDir, relFile);
      mkdirSync(dirname(absFile), { recursive: true });
      writeFileSync(absFile, content, 'utf8');
    }
  }

  return root;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('workspace package dependency audit', () => {
  it('flags runtime imports declared only in devDependencies while allowing type-only and declaration-file imports from devDependencies', () => {
    const root = createSyntheticWorkspace({
      'libs/contracts': {
        manifest: { name: '@test/contracts', exports: { '.': './src/index.ts' } },
        files: { 'src/index.ts': 'export const VALUE = 1;\nexport type Shape = { id: string };\n' },
      },
      'libs/consumer': {
        manifest: {
          name: '@test/consumer',
          devDependencies: {
            '@test/contracts': 'workspace:*',
            'dev-only-pkg': '^1.0.0',
          },
        },
        files: {
          'src/static-runtime.ts': "import { VALUE } from '@test/contracts';\nexport const x = VALUE;\n",
          'src/side-effect.ts': "import 'dev-only-pkg';\n",
          'src/reexport-runtime.ts': "export { VALUE } from '@test/contracts';\n",
          'src/star-reexport.ts': "export * from 'dev-only-pkg';\n",
          'src/dynamic-runtime.ts': "export const load = () => import('dev-only-pkg');\n",
          'src/cjs-require.ts': "declare const require: (id: string) => unknown;\nexport const mod = require('dev-only-pkg');\n",
          'src/mixed-type-and-value.ts': "import { type Shape, VALUE } from '@test/contracts';\nexport const fn = (s: Shape) => [s, VALUE];\n",
          'src/ambient.d.ts': "import { Shape } from '@test/contracts';\nexport type Wrapped = Shape;\n",
          'src/type-only.ts': [
            "import type { Shape } from '@test/contracts';",
            "import { type Shape as Shape2 } from '@test/contracts';",
            "export type { Shape } from '@test/contracts';",
            "export { type Shape as Shape3 } from '@test/contracts';",
            "export type Ref = import('dev-only-pkg').Thing;",
            'export type Combined = Shape | Shape2 | Shape3 | Ref;',
          ].join('\n'),
        },
      },
    });

    expect(auditWorkspaceDependencies({ repoRoot: root }).issues).toEqual([
      {
        kind: 'runtime-import-in-dev-dependencies',
        packageDir: 'libs/consumer',
        packageName: '@test/consumer',
        file: 'src/cjs-require.ts',
        dependency: 'dev-only-pkg',
        specifier: 'dev-only-pkg',
      },
      {
        kind: 'runtime-import-in-dev-dependencies',
        packageDir: 'libs/consumer',
        packageName: '@test/consumer',
        file: 'src/dynamic-runtime.ts',
        dependency: 'dev-only-pkg',
        specifier: 'dev-only-pkg',
      },
      {
        kind: 'runtime-import-in-dev-dependencies',
        packageDir: 'libs/consumer',
        packageName: '@test/consumer',
        file: 'src/mixed-type-and-value.ts',
        dependency: '@test/contracts',
        specifier: '@test/contracts',
      },
      {
        kind: 'runtime-import-in-dev-dependencies',
        packageDir: 'libs/consumer',
        packageName: '@test/consumer',
        file: 'src/reexport-runtime.ts',
        dependency: '@test/contracts',
        specifier: '@test/contracts',
      },
      {
        kind: 'runtime-import-in-dev-dependencies',
        packageDir: 'libs/consumer',
        packageName: '@test/consumer',
        file: 'src/side-effect.ts',
        dependency: 'dev-only-pkg',
        specifier: 'dev-only-pkg',
      },
      {
        kind: 'runtime-import-in-dev-dependencies',
        packageDir: 'libs/consumer',
        packageName: '@test/consumer',
        file: 'src/star-reexport.ts',
        dependency: 'dev-only-pkg',
        specifier: 'dev-only-pkg',
      },
      {
        kind: 'runtime-import-in-dev-dependencies',
        packageDir: 'libs/consumer',
        packageName: '@test/consumer',
        file: 'src/static-runtime.ts',
        dependency: '@test/contracts',
        specifier: '@test/contracts',
      },
    ]);
  });

  it('flags undeclared runtime, JSX, type, dev-tool, and test imports while permitting builtins, virtual modules, skipped prefixes, build-time helpers, and root vitest', () => {
    const root = createSyntheticWorkspace({
      'libs/app': {
        manifest: {
          name: '@test/app',
          exports: { '.': './src/index.ts' },
          dependencies: {
            'declared-dep': '^1.0.0',
          },
          devDependencies: {
            'declared-dev': '^1.0.0',
            '@types/node': '^26',
          },
        },
        files: {
          'src/index.ts': [
            "import { readFileSync } from 'node:fs';",
            "import 'virtual:styles.css?inline';",
            "import '@test/app';",
            "import { ok } from 'declared-dep/subpath?worker';",
            "import { missing } from 'phantom-runtime/entry';",
            "import type { MissingType } from 'phantom-type';",
            '/// <reference types="node" />',
            'export const used = [readFileSync, ok, missing] as unknown as MissingType;',
          ].join('\n'),
          'src/view.tsx': 'export const View = () => <div />;\n',
          'src/build-routes.ts': "import 'declared-dev';\n",
          'installers/client-template.js': "import 'end-user-local-plugin';\n",
          'vite.config.ts': "import 'declared-dev';\nimport 'phantom-build-plugin';\n",
          '__tests__/index_test.ts': [
            "import { expect, it } from 'vitest';",
            "import 'declared-dev';",
            "import 'phantom-test-helper';",
            'it("runs", () => expect(true).toBe(true));',
          ].join('\n'),
        },
      },
    });

    expect(auditWorkspaceDependencies({
      repoRoot: root,
      skippedRepoPrefixes: ['libs/app/installers/'],
      buildTimeRepoFiles: ['libs/app/src/build-routes.ts'],
    }).issues).toEqual([
      {
        kind: 'undeclared-test-import',
        packageDir: 'libs/app',
        packageName: '@test/app',
        file: '__tests__/index_test.ts',
        dependency: 'phantom-test-helper',
        specifier: 'phantom-test-helper',
      },
      {
        kind: 'undeclared-runtime-import',
        packageDir: 'libs/app',
        packageName: '@test/app',
        file: 'src/index.ts',
        dependency: 'phantom-runtime',
        specifier: 'phantom-runtime/entry',
      },
      {
        kind: 'undeclared-type-import',
        packageDir: 'libs/app',
        packageName: '@test/app',
        file: 'src/index.ts',
        dependency: 'phantom-type',
        specifier: 'phantom-type',
      },
      {
        kind: 'undeclared-runtime-import',
        packageDir: 'libs/app',
        packageName: '@test/app',
        file: 'src/view.tsx',
        dependency: 'react',
        specifier: 'react/jsx-runtime',
      },
      {
        kind: 'undeclared-dev-tool-import',
        packageDir: 'libs/app',
        packageName: '@test/app',
        file: 'vite.config.ts',
        dependency: 'phantom-build-plugin',
        specifier: 'phantom-build-plugin',
      },
    ]);
  });

  it('flags unknown workspace dependencies and disallowed packages leaking into a production runtime closure', () => {
    const root = createSyntheticWorkspace({
      'libs/test-utils': {
        manifest: { name: '@floway-dev/test-utils', dependencies: { vitest: '4.1.10' } },
      },
      'tools/repo': {
        manifest: { name: '@floway-dev/tools' },
      },
      'tools/plugin-sdk': {
        manifest: { name: '@floway-dev/plugin-sdk' },
      },
      'libs/shared': {
        manifest: {
          name: '@floway-dev/shared',
          dependencies: {
            '@floway-dev/test-utils': 'workspace:*',
            '@floway-dev/tools': 'workspace:*',
            '@floway-dev/plugin-sdk': 'workspace:*',
            '@floway-dev/nonexistent': 'workspace:*',
          },
        },
      },
      'platforms/app': {
        manifest: {
          name: '@floway-dev/platform-app',
          dependencies: { '@floway-dev/shared': 'workspace:*' },
        },
      },
    });

    expect(auditWorkspaceDependencies({
      repoRoot: root,
      prodClosureRoots: ['@floway-dev/platform-app'],
    }).issues).toEqual([
      {
        kind: 'unknown-workspace-dependency',
        packageDir: 'libs/shared',
        packageName: '@floway-dev/shared',
        dependency: '@floway-dev/nonexistent',
      },
      {
        kind: 'disallowed-prod-closure-package',
        packageDir: 'platforms/app',
        packageName: '@floway-dev/platform-app',
        dependency: '@floway-dev/plugin-sdk',
      },
      {
        kind: 'disallowed-prod-closure-package',
        packageDir: 'platforms/app',
        packageName: '@floway-dev/platform-app',
        dependency: '@floway-dev/test-utils',
      },
      {
        kind: 'disallowed-prod-closure-package',
        packageDir: 'platforms/app',
        packageName: '@floway-dev/platform-app',
        dependency: '@floway-dev/tools',
      },
    ]);
  });

  it('passes across every workspace package and production runtime closure in this repository', () => {
    const report = auditWorkspaceDependencies({
      prodClosureRoots: [
        '@floway-dev/platform-node',
        '@floway-dev/platform-cloudflare',
        '@floway-dev/web',
      ],
    });

    expect(report.issues).toEqual([]);
    expect(report.packageCount).toBe(discoverWorkspacePackageDirs().length);
    expect(report.fileCount).toBeGreaterThan(0);

    const nodeClosure = report.prodClosures.get('@floway-dev/platform-node');
    const cfClosure = report.prodClosures.get('@floway-dev/platform-cloudflare');
    const webClosure = report.prodClosures.get('@floway-dev/web');

    expect(nodeClosure?.has('@floway-dev/gateway-scheduled')).toBe(true);
    expect(nodeClosure?.has('@floway-dev/gateway-contracts')).toBe(true);
    expect(cfClosure?.has('@floway-dev/gateway-scheduled')).toBe(true);
    expect(cfClosure?.has('@floway-dev/gateway-contracts')).toBe(true);
    expect(webClosure?.has('@floway-dev/web-ui')).toBe(true);
    expect(webClosure?.has('@floway-dev/gateway')).toBe(false);
    for (const closure of [nodeClosure, cfClosure, webClosure]) {
      expect(closure?.has('@floway-dev/plugin-sdk')).toBe(false);
      expect(closure?.has('@floway-dev/tools')).toBe(false);
      expect(closure?.has('@floway-dev/test-utils')).toBe(false);
    }
    // Parsing every TypeScript file across all workspace packages exceeds
    // Vitest's 5s default under CI shard contention.
  }, 30_000);
});
