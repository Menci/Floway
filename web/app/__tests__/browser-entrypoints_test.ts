import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, resolve } from 'node:path';

import { build, type Plugin } from 'vite';
import { expect, test } from 'vitest';
import { parse as parseYaml } from 'yaml';

const repoRoot = resolve(import.meta.dirname, '../../..');
const webRoot = resolve(repoRoot, 'web/app');

type PackageExportTarget = string | { import?: string; types?: string };

interface PackageManifest {
  name: string;
  dependencies?: Record<string, string>;
  exports?: Record<string, PackageExportTarget>;
}

interface WorkspacePackage {
  name: string;
  relDir: string;
  manifest: PackageManifest;
}

const readJson = <T>(filePath: string): T =>
  JSON.parse(readFileSync(filePath, 'utf8')) as T;

const discoverWorkspacePackages = (): Map<string, WorkspacePackage> => {
  const workspaceConfig = parseYaml(readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8')) as {
    packages: string[];
  };
  const byName = new Map<string, WorkspacePackage>();
  for (const pattern of workspaceConfig.packages) {
    const normalized = pattern.trim().replace(/\/+$/, '');
    for (const match of globSync(normalized, { cwd: repoRoot })) {
      const relDir = match.replaceAll('\\', '/').replace(/\/+$/, '');
      const pkgJsonPath = join(repoRoot, relDir, 'package.json');
      if (!statSync(join(repoRoot, relDir)).isDirectory() || !existsSync(pkgJsonPath)) continue;
      const manifest = readJson<PackageManifest>(pkgJsonPath);
      byName.set(manifest.name, { name: manifest.name, relDir, manifest });
    }
  }
  return byName;
};

const isWebPackageDir = (relDir: string): boolean =>
  relDir.startsWith('web/')
  || /^upstreams\/[^/]+\/web$/.test(relDir);

const isBrowserSafeSharedDir = (relDir: string): boolean =>
  relDir === 'libs/plugin-contracts'
  || relDir === 'libs/pricing'
  || relDir === 'libs/protocols'
  || /^libs\/[^/]+\/shared$/.test(relDir)
  || /^upstreams\/[^/]+\/shared$/.test(relDir)
  || relDir === 'gateway/access-control'
  || /^gateway\/[^/]+\/shared$/.test(relDir)
  || relDir === 'gateway/contracts';

const resolveRuntimeImportTarget = (target: PackageExportTarget): string | null => {
  if (typeof target === 'string') return target;
  return typeof target.import === 'string' ? target.import : null;
};

const discoverBrowserEntries = (): {
  runtimeWorkspaceDeps: WorkspacePackage[];
  browserEntries: [string, string][];
} => {
  const workspacePackages = discoverWorkspacePackages();
  const seen = new Map<string, WorkspacePackage>();
  const queue = [...workspacePackages.values()].filter(pkg => isWebPackageDir(pkg.relDir));
  const browserEntries: [string, string][] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const depNames = Object.keys(current.manifest.dependencies ?? {})
      .filter(name => name.startsWith('@floway-dev/'))
      .sort();

    for (const depName of depNames) {
      if (seen.has(depName)) continue;
      const pkg = workspacePackages.get(depName);
      if (!pkg) {
        throw new Error(`${current.relDir} runtime dependency ${depName} was not found in pnpm-workspace.yaml`);
      }
      seen.set(depName, pkg);
      if (isWebPackageDir(pkg.relDir)) {
        queue.push(pkg);
        continue;
      }

      const shortName = depName.replace(/^@floway-dev\//, '');
      const packageExports = pkg.manifest.exports ?? {};
      let exportedCount = 0;
      for (const [subpath, target] of Object.entries(packageExports)) {
        if (subpath === './testing' || subpath.startsWith('./testing/')) continue;
        const importTarget = resolveRuntimeImportTarget(target);
        if (importTarget === null) continue;
        const entryName = subpath === '.'
          ? shortName
          : `${shortName}-${subpath.slice(2).replaceAll('/', '-')}`;
        browserEntries.push([entryName, resolve(repoRoot, pkg.relDir, importTarget)]);
        exportedCount += 1;
      }

      if (exportedCount === 0) {
        throw new Error(`${current.relDir} runtime dependency ${depName} (${pkg.relDir}) exposes no runtime import subpaths`);
      }
    }
  }

  return { runtimeWorkspaceDeps: [...seen.values()], browserEntries };
};

const browserGuard = (): Plugin => ({
  name: 'browser-boundary-guard',
  enforce: 'pre',
  resolveId(source) {
    if (isBuiltin(source) || source.startsWith('bun:') || source.startsWith('cloudflare:')) {
      throw new Error(`Backend-only import: ${source}`);
    }
  },
});

test('web/* and upstreams/*/web runtime workspace dependencies are restricted to web packages and browser-safe shared packages', () => {
  const { runtimeWorkspaceDeps } = discoverBrowserEntries();
  expect(runtimeWorkspaceDeps.length).toBeGreaterThan(0);

  const unexpected = runtimeWorkspaceDeps
    .filter(pkg => !isWebPackageDir(pkg.relDir) && !isBrowserSafeSharedDir(pkg.relDir))
    .map(pkg => `${pkg.name} (${pkg.relDir})`);
  expect(unexpected).toEqual([]);
});

test('browser-shared workspace packages exclude backend modules even without tree-shaking', async () => {
  const { browserEntries } = discoverBrowserEntries();
  expect(browserEntries.length).toBeGreaterThan(0);

  const modules = new Set<string>();
  const entryExports = new Map<string, string[]>();
  await build({
    root: webRoot,
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
    plugins: [browserGuard(), {
      name: 'inspect-browser-boundaries',
      generateBundle(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk') continue;
          for (const id of Object.keys(chunk.modules)) modules.add(id.replaceAll('\\', '/'));
          if (chunk.isEntry) entryExports.set(chunk.name, chunk.exports);
        }
      },
    }],
    build: {
      write: false,
      minify: false,
      lib: {
        entry: Object.fromEntries(browserEntries),
        formats: ['es'],
      },
      rolldownOptions: { treeshake: false },
    },
  });

  expect([...entryExports.keys()].sort()).toEqual(browserEntries.map(([name]) => name).sort());
  expect(modules.size).toBeGreaterThan(browserEntries.length);
  expect([...modules].filter(id =>
    /\/libs\/(http|pipeline|platform|translate|test-utils)\//.test(id)
    || /\/libs\/[^/]+\/runtime\//.test(id)
    || /\/upstreams\/[^/]+\/(runtime|control-plane)\//.test(id)
    || /\/gateway\/(repo|runtime|dial|catalog|web-search|data-plane|control-plane|scheduled|app|dump)\//.test(id)
    || /\/gateway\/[^/]+\/runtime\//.test(id)
    || /\/platforms\/(node|cloudflare)\//.test(id))).toEqual([]);
});

test.each([
  ['node-builtin', 'export { readFileSync } from "node:fs";', /node:fs/],
  ['gateway-types-only', 'export * from "@floway-dev/gateway/app-type";', /"\.\/app-type" is not exported under the conditions/],
] as const)('browser build rejects %s', async (name, source, expected) => {
  const id = `\0${name}`;
  await expect(build({
    root: webRoot,
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
    plugins: [browserGuard(), {
      name: 'browser-boundary-probe',
      enforce: 'pre',
      resolveId(specifier) {
        if (specifier === name || specifier.endsWith(`/${name}`)) return id;
      },
      load(moduleId) {
        if (moduleId === id) return source;
      },
    }],
    build: {
      write: false,
      lib: { entry: name, formats: ['es'] },
      rolldownOptions: { treeshake: false },
    },
  })).rejects.toThrow(expected);
});
