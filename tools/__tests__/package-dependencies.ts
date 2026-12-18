import { readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSync, Visitor, type ExportNamedDeclaration, type ImportDeclaration } from 'oxc-parser';

import { discoverWorkspacePackageDirs } from '../src/workspace.ts';

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.react-router',
  '.wrangler',
  'coverage',
]);

const CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$/;
const VITEST_CONFIG_PATTERN = /^vitest(?:\.[^/]+)?\.config\.[cm]?[jt]s$/;
const PACKAGE_CONFIG_PATTERN = /^[^/]+\.config\.[cm]?[jt]s$/;
const VIRTUAL_SCHEME_PATTERN = /^(?:node|bun|cloudflare|virtual|data|https?):/;

// Client-side installer and agent extension templates are embedded as verbatim
// strings into `script-assets.generated.ts` and run on end-user machines, never
// inside Floway's server or browser runtimes.
const DEFAULT_SKIPPED_REPO_PREFIXES = [
  'gateway/agent-setup/runtime/installers/',
] as const;

// Build-time helpers loaded by Vite or `@react-router/dev` while constructing
// the web bundle (where `web/app`'s devDependencies are installed), never
// imported by shipped browser code.
const DEFAULT_BUILD_TIME_REPO_FILES = [
  'web/app/css-compatibility.ts',
  'web/app/src/routes.ts',
] as const;

// Packages that must never become reachable through production runtime edges
// (`dependencies`, `peerDependencies`, `optionalDependencies`) of a shipped app.
const DEFAULT_DISALLOWED_PROD_PACKAGES = [
  '@floway-dev/plugin-sdk',
  '@floway-dev/test-utils',
  '@floway-dev/tools',
] as const;

// Root `package.json` owns the Vitest runner shared by every package's test
// suite and `vitest*.config.ts`.
const ROOT_TEST_RUNNER_PACKAGES = new Set(['vitest']);

export type DependencyIssueKind =
  | 'runtime-import-in-dev-dependencies'
  | 'undeclared-runtime-import'
  | 'undeclared-type-import'
  | 'undeclared-dev-tool-import'
  | 'undeclared-test-import'
  | 'unknown-workspace-dependency'
  | 'disallowed-prod-closure-package';

export interface DependencyIssue {
  kind: DependencyIssueKind;
  packageDir: string;
  packageName: string;
  file?: string;
  dependency: string;
  specifier?: string;
}

export interface WorkspaceDependencyAuditReport {
  issues: DependencyIssue[];
  packageCount: number;
  fileCount: number;
  prodClosures: Map<string, Set<string>>;
}

export interface AuditWorkspaceDependenciesOptions {
  repoRoot?: string;
  skippedRepoPrefixes?: readonly string[];
  buildTimeRepoFiles?: readonly string[];
  prodClosureRoots?: readonly string[];
  disallowedProdPackages?: readonly string[];
}

interface PackageManifest {
  name?: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface WorkspacePackage {
  name: string;
  relDir: string;
  absDir: string;
  hasExports: boolean;
  runtimeDeps: Set<string>;
  devDeps: Set<string>;
  allDeps: Set<string>;
  declaredSpecs: Map<string, string>;
}

interface ModuleReference {
  specifier: string;
  usage: 'runtime' | 'type';
  isTypeReferenceDirective: boolean;
}

type FileRole = 'skip' | 'runtime' | 'dev-tool' | 'test';

const readManifest = (pkgJsonPath: string): PackageManifest =>
  JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as PackageManifest;

const TYPE_REFERENCE_DIRECTIVE_PATTERN = /^\/\s*<reference\s+types\s*=\s*["']([^"']+)["']\s*\/>/;

const readStringLiteralValue = (node: { type: string; value?: unknown; expressions?: unknown[]; quasis?: Array<{ value: { cooked: string | null } }> }): string | null => {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions?.length === 0 && node.quasis?.length === 1) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
};

const isImportDeclarationTypeOnly = (node: ImportDeclaration, isDeclarationFile: boolean): boolean => {
  if (isDeclarationFile || node.importKind === 'type') return true;
  if (node.specifiers.length === 0) return false;
  return node.specifiers.every(specifier => specifier.type === 'ImportSpecifier' && specifier.importKind === 'type');
};

const isExportNamedDeclarationTypeOnly = (node: ExportNamedDeclaration, isDeclarationFile: boolean): boolean => {
  if (isDeclarationFile || node.exportKind === 'type') return true;
  if (node.specifiers.length === 0) return false;
  return node.specifiers.every(specifier => specifier.exportKind === 'type');
};

const extractModuleReferences = (filePath: string, content: string): ModuleReference[] => {
  const { program, comments } = parseSync(filePath, content);
  const isDeclarationFile = DECLARATION_FILE_PATTERN.test(filePath);
  const references: ModuleReference[] = [];
  let hasJsx = false;

  for (const comment of comments) {
    if (comment.type !== 'Line') continue;
    const match = TYPE_REFERENCE_DIRECTIVE_PATTERN.exec(comment.value);
    if (match?.[1]) {
      references.push({
        specifier: match[1],
        usage: 'type',
        isTypeReferenceDirective: true,
      });
    }
  }

  new Visitor({
    ImportDeclaration(node) {
      references.push({
        specifier: node.source.value,
        usage: isImportDeclarationTypeOnly(node, isDeclarationFile) ? 'type' : 'runtime',
        isTypeReferenceDirective: false,
      });
    },
    ExportNamedDeclaration(node) {
      if (!node.source) return;
      references.push({
        specifier: node.source.value,
        usage: isExportNamedDeclarationTypeOnly(node, isDeclarationFile) ? 'type' : 'runtime',
        isTypeReferenceDirective: false,
      });
    },
    ExportAllDeclaration(node) {
      references.push({
        specifier: node.source.value,
        usage: isDeclarationFile || node.exportKind === 'type' ? 'type' : 'runtime',
        isTypeReferenceDirective: false,
      });
    },
    TSImportEqualsDeclaration(node) {
      if (node.moduleReference.type !== 'TSExternalModuleReference') return;
      references.push({
        specifier: node.moduleReference.expression.value,
        usage: isDeclarationFile || node.importKind === 'type' ? 'type' : 'runtime',
        isTypeReferenceDirective: false,
      });
    },
    ImportExpression(node) {
      const specifier = readStringLiteralValue(node.source);
      if (specifier === null) return;
      references.push({
        specifier,
        usage: isDeclarationFile ? 'type' : 'runtime',
        isTypeReferenceDirective: false,
      });
    },
    CallExpression(node) {
      if (node.arguments.length === 0) return;
      const firstArg = node.arguments[0]!;
      const specifier = readStringLiteralValue(firstArg);
      if (specifier === null) return;
      const isRequireCall = node.callee.type === 'Identifier' && node.callee.name === 'require';
      const isRequireResolveCall = node.callee.type === 'MemberExpression'
        && !node.callee.computed
        && node.callee.object.type === 'Identifier'
        && node.callee.object.name === 'require'
        && node.callee.property.type === 'Identifier'
        && node.callee.property.name === 'resolve';
      if (isRequireCall || isRequireResolveCall) {
        references.push({
          specifier,
          usage: isDeclarationFile ? 'type' : 'runtime',
          isTypeReferenceDirective: false,
        });
      }
    },
    TSImportType(node) {
      if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
        references.push({
          specifier: node.source.value,
          usage: 'type',
          isTypeReferenceDirective: false,
        });
      }
    },
    JSXElement() {
      if (!isDeclarationFile) hasJsx = true;
    },
    JSXFragment() {
      if (!isDeclarationFile) hasJsx = true;
    },
  }).visit(program);

  if (hasJsx) {
    references.push({
      specifier: 'react/jsx-runtime',
      usage: 'runtime',
      isTypeReferenceDirective: false,
    });
  }

  return references;
};

const extractExternalPackageName = (specifier: string): string | null => {
  const cleaned = specifier.split(/[?#]/, 1)[0]!.trim();
  if (
    cleaned === ''
    || cleaned.startsWith('.')
    || cleaned.startsWith('/')
    || cleaned.startsWith('#')
    || VIRTUAL_SCHEME_PATTERN.test(cleaned)
    || isBuiltin(cleaned)
  ) {
    return null;
  }

  if (cleaned.startsWith('@')) {
    const [scope, name] = cleaned.split('/');
    if (!scope || !name) return null;
    return `${scope}/${name}`;
  }

  return cleaned.split('/')[0] ?? null;
};

const toDefinitelyTypedPackageName = (packageName: string): string => {
  if (packageName.startsWith('@')) {
    const [scope, name] = packageName.slice(1).split('/');
    return `@types/${scope}__${name}`;
  }
  return `@types/${packageName}`;
};

const listPackageCodeFiles = (
  packageAbsDir: string,
  nestedPackageAbsDirs: ReadonlySet<string>,
): string[] => {
  const files: string[] = [];

  const walk = (currentAbsDir: string, currentRelDir: string): void => {
    for (const entry of readdirSync(currentAbsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const childAbsDir = join(currentAbsDir, entry.name);
        if (nestedPackageAbsDirs.has(childAbsDir)) continue;
        walk(
          childAbsDir,
          currentRelDir === '' ? entry.name : `${currentRelDir}/${entry.name}`,
        );
      } else if (entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name))) {
        files.push(currentRelDir === '' ? entry.name : `${currentRelDir}/${entry.name}`);
      }
    }
  };

  walk(packageAbsDir, '');
  return files.sort();
};

const classifyPackageFile = (
  packageRelDir: string,
  relFile: string,
  skippedRepoPrefixes: readonly string[],
  buildTimeRepoFiles: ReadonlySet<string>,
): FileRole => {
  const repoRelFile = `${packageRelDir}/${relFile}`;
  if (skippedRepoPrefixes.some(prefix => repoRelFile.startsWith(prefix))) {
    return 'skip';
  }
  if (relFile.startsWith('__tests__/') || VITEST_CONFIG_PATTERN.test(relFile)) {
    return 'test';
  }
  if (
    relFile.startsWith('scripts/')
    || PACKAGE_CONFIG_PATTERN.test(relFile)
    || buildTimeRepoFiles.has(repoRelFile)
  ) {
    return 'dev-tool';
  }
  return 'runtime';
};

const loadWorkspacePackages = (repoRoot: string): Map<string, WorkspacePackage> => {
  const packages = new Map<string, WorkspacePackage>();

  for (const relDir of discoverWorkspacePackageDirs(repoRoot)) {
    const absDir = join(repoRoot, relDir);
    const manifest = readManifest(join(absDir, 'package.json'));
    if (!manifest.name) {
      throw new Error(`Workspace package at ${relDir} is missing a "name" field.`);
    }

    const runtimeDeps = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]);
    const devDeps = new Set(Object.keys(manifest.devDependencies ?? {}));
    const allDeps = new Set([...runtimeDeps, ...devDeps]);
    const declaredSpecs = new Map<string, string>();

    for (const section of [
      manifest.dependencies,
      manifest.peerDependencies,
      manifest.optionalDependencies,
      manifest.devDependencies,
    ]) {
      for (const [depName, spec] of Object.entries(section ?? {})) {
        declaredSpecs.set(depName, spec);
      }
    }

    packages.set(manifest.name, {
      name: manifest.name,
      relDir,
      absDir,
      hasExports: manifest.exports !== undefined,
      runtimeDeps,
      devDeps,
      allDeps,
      declaredSpecs,
    });
  }

  return packages;
};

export const computeProdWorkspaceClosure = (
  packages: ReadonlyMap<string, Pick<WorkspacePackage, 'runtimeDeps'>>,
  rootPackageName: string,
): Set<string> => {
  if (!packages.has(rootPackageName)) {
    throw new Error(`Production closure root package "${rootPackageName}" was not found in pnpm-workspace.yaml.`);
  }

  const visited = new Set<string>([rootPackageName]);
  const queue = [rootPackageName];

  while (queue.length > 0) {
    const current = packages.get(queue.shift()!)!;
    for (const depName of current.runtimeDeps) {
      if (!packages.has(depName) || visited.has(depName)) continue;
      visited.add(depName);
      queue.push(depName);
    }
  }

  return visited;
};

export const auditWorkspaceDependencies = (
  options: AuditWorkspaceDependenciesOptions = {},
): WorkspaceDependencyAuditReport => {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const skippedRepoPrefixes = options.skippedRepoPrefixes ?? DEFAULT_SKIPPED_REPO_PREFIXES;
  const buildTimeRepoFiles = new Set(options.buildTimeRepoFiles ?? DEFAULT_BUILD_TIME_REPO_FILES);
  const disallowedProdPackages = new Set(options.disallowedProdPackages ?? DEFAULT_DISALLOWED_PROD_PACKAGES);
  const packages = loadWorkspacePackages(repoRoot);
  const allPackageAbsDirs = new Set([...packages.values()].map(pkg => pkg.absDir));
  const issues = new Map<string, DependencyIssue>();
  const prodClosures = new Map<string, Set<string>>();
  let fileCount = 0;

  const recordIssue = (issue: DependencyIssue): void => {
    const key = `${issue.kind}\0${issue.packageDir}\0${issue.file ?? ''}\0${issue.dependency}`;
    if (!issues.has(key)) issues.set(key, issue);
  };

  for (const pkg of packages.values()) {
    for (const [depName, spec] of pkg.declaredSpecs) {
      if ((spec.startsWith('workspace:') || depName.startsWith('@floway-dev/')) && !packages.has(depName)) {
        recordIssue({
          kind: 'unknown-workspace-dependency',
          packageDir: pkg.relDir,
          packageName: pkg.name,
          dependency: depName,
        });
      }
    }

    for (const relFile of listPackageCodeFiles(pkg.absDir, allPackageAbsDirs)) {
      const role = classifyPackageFile(pkg.relDir, relFile, skippedRepoPrefixes, buildTimeRepoFiles);
      if (role === 'skip') continue;
      fileCount += 1;

      const absFile = join(pkg.absDir, relFile);
      const references = extractModuleReferences(absFile, readFileSync(absFile, 'utf8'));

      for (const reference of references) {
        const depName = extractExternalPackageName(reference.specifier);
        if (!depName) continue;
        if (depName === pkg.name && pkg.hasExports) continue;

        const isDeclaredInAnySection = pkg.allDeps.has(depName)
          || (reference.isTypeReferenceDirective && pkg.allDeps.has(toDefinitelyTypedPackageName(depName)));

        if (role === 'runtime') {
          if (reference.usage === 'runtime') {
            if (pkg.runtimeDeps.has(depName)) continue;
            recordIssue({
              kind: pkg.devDeps.has(depName)
                ? 'runtime-import-in-dev-dependencies'
                : 'undeclared-runtime-import',
              packageDir: pkg.relDir,
              packageName: pkg.name,
              file: relFile,
              dependency: depName,
              specifier: reference.specifier,
            });
          } else if (!isDeclaredInAnySection) {
            recordIssue({
              kind: 'undeclared-type-import',
              packageDir: pkg.relDir,
              packageName: pkg.name,
              file: relFile,
              dependency: depName,
              specifier: reference.specifier,
            });
          }
        } else if (role === 'dev-tool') {
          if (!isDeclaredInAnySection) {
            recordIssue({
              kind: 'undeclared-dev-tool-import',
              packageDir: pkg.relDir,
              packageName: pkg.name,
              file: relFile,
              dependency: depName,
              specifier: reference.specifier,
            });
          }
        } else if (!ROOT_TEST_RUNNER_PACKAGES.has(depName) && !isDeclaredInAnySection) {
          recordIssue({
            kind: 'undeclared-test-import',
            packageDir: pkg.relDir,
            packageName: pkg.name,
            file: relFile,
            dependency: depName,
            specifier: reference.specifier,
          });
        }
      }
    }
  }

  for (const rootPackageName of options.prodClosureRoots ?? []) {
    const rootPkg = packages.get(rootPackageName);
    if (!rootPkg) {
      throw new Error(`Production closure root package "${rootPackageName}" was not found in pnpm-workspace.yaml.`);
    }
    const closure = computeProdWorkspaceClosure(packages, rootPackageName);
    prodClosures.set(rootPackageName, closure);
    for (const packageName of closure) {
      if (disallowedProdPackages.has(packageName)) {
        recordIssue({
          kind: 'disallowed-prod-closure-package',
          packageDir: rootPkg.relDir,
          packageName: rootPkg.name,
          dependency: packageName,
        });
      }
    }
  }

  const sortedIssues = [...issues.values()].sort((a, b) =>
    a.packageDir.localeCompare(b.packageDir)
    || (a.file ?? '').localeCompare(b.file ?? '')
    || a.dependency.localeCompare(b.dependency)
    || a.kind.localeCompare(b.kind));

  return {
    issues: sortedIssues,
    packageCount: packages.size,
    fileCount,
    prodClosures,
  };
};
