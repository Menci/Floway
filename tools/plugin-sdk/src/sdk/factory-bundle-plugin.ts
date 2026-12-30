import { isBuiltin } from 'node:module';

import {
  parseSync,
  type BindingPattern,
  type BindingRestElement,
  type ImportSpecifier,
  type ModuleExportName,
} from 'oxc-parser';
import type { Plugin } from 'vite';

import { auditFactoryModuleSource } from '@floway-dev/gateway-plugins/archive';
import {
  HOST_SERVER_MODULE_SPECIFIERS,
  HOST_WEB_MODULE_SPECIFIERS,
  type PluginSide,
} from '@floway-dev/gateway-plugins-shared';

const VALID_IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const DISALLOWED_PLATFORM_SCHEMES = ['node:', 'cloudflare:', 'bun:', 'deno:', 'workerd:'] as const;
const HOST_SERVER_MODULE_SPECIFIER_SET: ReadonlySet<string> = new Set(HOST_SERVER_MODULE_SPECIFIERS);
const HOST_WEB_MODULE_SPECIFIER_SET: ReadonlySet<string> = new Set(HOST_WEB_MODULE_SPECIFIERS);

// UI singletons shared by the Floway dashboard host: bundling a private copy
// into a `.flwplg` breaks React context, Fluent theme/portal state, router
// navigation, or i18n instances. Plugins must reach them through whitelisted
// host facades (`@floway-dev/web-winui`, `@floway-dev/web-ui`, `@floway-dev/web-i18n`).
const HOST_SHARED_UI_SINGLETON_PACKAGES = [
  '@fluentui/react-components',
  'i18next',
  'react-i18next',
  'react-router',
  'react-router-dom',
] as const;

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

interface ExportEntry {
  readonly exportedName: string;
  readonly localExpr: string;
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const stripQueryAndHash = (specifier: string): string => {
  const queryIndex = specifier.indexOf('?');
  const hashIndex = specifier.indexOf('#');
  const cut = queryIndex === -1
    ? hashIndex
    : hashIndex === -1
      ? queryIndex
      : Math.min(queryIndex, hashIndex);
  return cut === -1 ? specifier : specifier.slice(0, cut);
};

const extractPackageName = (specifier: string): string | null => {
  if (specifier.startsWith('@')) {
    const match = /^@[^/]+\/[^/]+/.exec(specifier);
    return match?.[0] ?? null;
  }
  const slashIndex = specifier.indexOf('/');
  return slashIndex === -1 ? specifier : specifier.slice(0, slashIndex);
};

const HOST_SHARED_PACKAGE_NAMES: ReadonlySet<string> = (() => {
  const names = new Set<string>(HOST_SHARED_UI_SINGLETON_PACKAGES);
  for (const specifier of [...HOST_SERVER_MODULE_SPECIFIERS, ...HOST_WEB_MODULE_SPECIFIERS]) {
    if (specifier.startsWith('@floway-dev/')) continue;
    const pkgName = extractPackageName(specifier);
    if (pkgName === null) {
      throw new Error(`Invalid host module specifier "${specifier}"`);
    }
    names.add(pkgName);
  }
  return names;
})();

const readModuleExportName = (node: ModuleExportName): string =>
  node.type === 'Identifier' ? node.name : node.value;

const extractPatternIdentifiers = (pattern: BindingPattern | BindingRestElement | null, out: string[]): void => {
  if (pattern === null) return;
  switch (pattern.type) {
  case 'Identifier':
    out.push(pattern.name);
    break;
  case 'AssignmentPattern':
    extractPatternIdentifiers(pattern.left, out);
    break;
  case 'RestElement':
    extractPatternIdentifiers(pattern.argument, out);
    break;
  case 'ObjectPattern':
    for (const prop of pattern.properties) {
      extractPatternIdentifiers(prop.type === 'RestElement' ? prop : prop.value, out);
    }
    break;
  case 'ArrayPattern':
    for (const element of pattern.elements) {
      extractPatternIdentifiers(element, out);
    }
    break;
  }
};

const formatPropertyBinding = (key: string, value: string): string => {
  if (VALID_IDENTIFIER_PATTERN.test(key)) {
    return key === value ? key : `${key}: ${value}`;
  }
  return `${JSON.stringify(key)}: ${value}`;
};

const defaultInteropExpr = (modVar: string): string =>
  `Object.prototype.hasOwnProperty.call(${modVar}, 'default') && ${modVar}.default !== undefined ? ${modVar}.default : ${modVar}`;

const pickUniquePrefix = (source: string, base: string): string => {
  let candidate = base;
  let suffix = 0;
  while (source.includes(candidate)) {
    suffix += 1;
    candidate = `${base}${suffix}_`;
  }
  return candidate;
};

const applyEdits = (source: string, edits: readonly TextEdit[]): string => {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let output = source;
  for (const edit of sorted) {
    output = `${output.slice(0, edit.start)}${edit.replacement}${output.slice(edit.end)}`;
  }
  return output;
};

const allowedHostSpecifiersForSide = (side: PluginSide): ReadonlySet<string> =>
  side === 'server' ? HOST_SERVER_MODULE_SPECIFIER_SET : HOST_WEB_MODULE_SPECIFIER_SET;

export interface TransformToPluginFactoryOptions {
  readonly filename: string;
  readonly side: PluginSide;
}

export interface TransformToPluginFactoryResult {
  readonly code: string;
  readonly importedSymbols: Record<string, Set<string>>;
  readonly exportedNames: ReadonlySet<string>;
  readonly hasNamespaceReexport: boolean;
}

export const transformChunkToPluginFactory = (
  code: string,
  options: TransformToPluginFactoryOptions,
): TransformToPluginFactoryResult => {
  const allowedHostSpecifiers = allowedHostSpecifiersForSide(options.side);
  const parsed = parseSync(options.filename, code, { sourceType: 'module' });
  if (parsed.errors.length > 0) {
    throw new Error(
      `Failed to parse emitted ${options.side} bundle "${options.filename}": ${parsed.errors.map(e => e.message).join('; ')}`,
    );
  }

  const importParam = pickUniquePrefix(code, '__flowayImport');
  const modPrefix = pickUniquePrefix(code, '__flowayMod_');
  const omitPrefix = pickUniquePrefix(code, '__flowayOmit_');
  const defaultExportVar = pickUniquePrefix(code, '__flowayDefaultExport');
  let modCounter = 0;
  let omitCounter = 0;
  const nextModVar = (): string => `${modPrefix}${modCounter++}`;
  const nextOmitVar = (): string => `${omitPrefix}${omitCounter++}`;

  const importedSymbols: Record<string, Set<string>> = {};
  const recordSymbol = (specifier: string, symbolName: string): void => {
    let set = importedSymbols[specifier];
    if (!set) {
      set = new Set<string>();
      importedSymbols[specifier] = set;
    }
    set.add(symbolName);
  };

  const ensureAllowedHost = (specifier: string): void => {
    if (!allowedHostSpecifiers.has(specifier)) {
      throw new Error(
        `Disallowed external import "${specifier}" in ${options.side} plugin bundle "${options.filename}". `
        + `Only whitelisted ${options.side} host modules may remain external.`,
      );
    }
  };

  const formatNamedImportDeclaration = (
    specifier: string,
    namedSpecs: readonly ImportSpecifier[],
    sourceExpr: string,
  ): string => {
    const bindings = namedSpecs.map(spec => {
      const importedName = readModuleExportName(spec.imported);
      recordSymbol(specifier, importedName);
      return formatPropertyBinding(importedName, spec.local.name);
    });
    return `  const { ${bindings.join(', ')} } = ${sourceExpr};`;
  };

  const hoistedImports: string[] = [];
  const edits: TextEdit[] = [];
  const exportEntries: ExportEntry[] = [];
  const exportSpreads: string[] = [];

  for (const statement of parsed.program.body) {
    if (statement.type === 'ImportDeclaration') {
      const specifier = statement.source.value;
      ensureAllowedHost(specifier);
      edits.push({ start: statement.start, end: statement.end, replacement: '' });

      if (statement.specifiers.length === 0) {
        recordSymbol(specifier, '*');
        hoistedImports.push(`  ${importParam}(${JSON.stringify(specifier)});`);
        continue;
      }

      const defaultSpecs = statement.specifiers.filter(s => s.type === 'ImportDefaultSpecifier');
      const namespaceSpecs = statement.specifiers.filter(s => s.type === 'ImportNamespaceSpecifier');
      const namedSpecs = statement.specifiers.filter(s => s.type === 'ImportSpecifier');

      if (defaultSpecs.length === 0 && namespaceSpecs.length === 1 && namedSpecs.length === 0) {
        recordSymbol(specifier, '*');
        hoistedImports.push(`  const ${namespaceSpecs[0]!.local.name} = ${importParam}(${JSON.stringify(specifier)});`);
        continue;
      }

      if (defaultSpecs.length === 0 && namespaceSpecs.length === 0 && namedSpecs.length > 0) {
        hoistedImports.push(
          formatNamedImportDeclaration(specifier, namedSpecs, `${importParam}(${JSON.stringify(specifier)})`),
        );
        continue;
      }

      const modVar = nextModVar();
      hoistedImports.push(`  const ${modVar} = ${importParam}(${JSON.stringify(specifier)});`);

      for (const spec of defaultSpecs) {
        recordSymbol(specifier, 'default');
        hoistedImports.push(`  const ${spec.local.name} = ${defaultInteropExpr(modVar)};`);
      }
      for (const spec of namespaceSpecs) {
        recordSymbol(specifier, '*');
        hoistedImports.push(`  const ${spec.local.name} = ${modVar};`);
      }
      if (namedSpecs.length > 0) {
        hoistedImports.push(formatNamedImportDeclaration(specifier, namedSpecs, modVar));
      }
      continue;
    }

    if (statement.type === 'ExportNamedDeclaration') {
      if (statement.source) {
        const specifier = statement.source.value;
        ensureAllowedHost(specifier);
        edits.push({ start: statement.start, end: statement.end, replacement: '' });
        const modVar = nextModVar();
        hoistedImports.push(`  const ${modVar} = ${importParam}(${JSON.stringify(specifier)});`);
        for (const spec of statement.specifiers) {
          const importedName = readModuleExportName(spec.local);
          const exportedName = readModuleExportName(spec.exported);
          recordSymbol(specifier, importedName);
          const localExpr = importedName === 'default'
            ? `(${defaultInteropExpr(modVar)})`
            : `${modVar}[${JSON.stringify(importedName)}]`;
          exportEntries.push({ exportedName, localExpr });
        }
        continue;
      }

      if (statement.declaration) {
        const decl = statement.declaration;
        edits.push({ start: statement.start, end: decl.start, replacement: '' });
        if (decl.type === 'VariableDeclaration') {
          const names: string[] = [];
          for (const declarator of decl.declarations) {
            extractPatternIdentifiers(declarator.id, names);
          }
          for (const name of names) {
            exportEntries.push({ exportedName: name, localExpr: name });
          }
        } else if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
          const name = decl.id!.name;
          exportEntries.push({ exportedName: name, localExpr: name });
        }
        continue;
      }

      edits.push({ start: statement.start, end: statement.end, replacement: '' });
      for (const spec of statement.specifiers) {
        const localName = readModuleExportName(spec.local);
        const exportedName = readModuleExportName(spec.exported);
        exportEntries.push({ exportedName, localExpr: localName });
      }
      continue;
    }

    if (statement.type === 'ExportDefaultDeclaration') {
      const decl = statement.declaration;
      if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
        edits.push({ start: statement.start, end: decl.start, replacement: '' });
        exportEntries.push({ exportedName: 'default', localExpr: decl.id.name });
      } else {
        edits.push({ start: statement.start, end: decl.start, replacement: `const ${defaultExportVar} = ` });
        exportEntries.push({ exportedName: 'default', localExpr: defaultExportVar });
      }
      continue;
    }

    if (statement.type === 'ExportAllDeclaration') {
      const specifier = statement.source.value;
      ensureAllowedHost(specifier);
      edits.push({ start: statement.start, end: statement.end, replacement: '' });
      recordSymbol(specifier, '*');
      const modVar = nextModVar();
      hoistedImports.push(`  const ${modVar} = ${importParam}(${JSON.stringify(specifier)});`);
      if (statement.exported) {
        exportEntries.push({
          exportedName: readModuleExportName(statement.exported),
          localExpr: modVar,
        });
      } else {
        // Per ESM semantics, `export * from 'mod'` re-exports all bindings except `default`.
        const omitVar = nextOmitVar();
        const restVar = nextModVar();
        hoistedImports.push(`  const { default: ${omitVar}, ...${restVar} } = ${modVar};`);
        exportSpreads.push(`...${restVar}`);
      }
    }
  }

  const rewrittenBody = applyEdits(code, edits).trim();
  const returnParts = [
    ...exportSpreads,
    ...exportEntries.map(entry => formatPropertyBinding(entry.exportedName, entry.localExpr)),
  ];

  const sections: string[] = [`export default (${importParam}) => {`];
  if (hoistedImports.length > 0) {
    sections.push(hoistedImports.join('\n'));
  }
  if (rewrittenBody.length > 0) {
    sections.push(rewrittenBody);
  }
  sections.push(`  return { ${returnParts.join(', ')} };`);
  sections.push('};');

  const finalCode = `${sections.join('\n')}\n`;
  const auditDiagnostics = auditFactoryModuleSource(options.side, options.filename, finalCode);
  if (auditDiagnostics.length > 0) {
    throw new Error(
      `Compiled ${options.side} plugin bundle failed residual-import audit:\n${auditDiagnostics.map(d => d.message).join('\n')}`,
    );
  }

  return {
    code: finalCode,
    importedSymbols,
    exportedNames: new Set(exportEntries.map(entry => entry.exportedName)),
    hasNamespaceReexport: exportSpreads.length > 0,
  };
};

export interface PluginFactoryBundleCapture {
  importedSymbols: Record<string, Set<string>>;
  exportedNames: ReadonlySet<string>;
  hasNamespaceReexport: boolean;
  bundledModuleIds: readonly string[];
  emittedCss: string;
}

export interface PluginFactoryBundlerOptions {
  readonly side: PluginSide;
  readonly allowedBundledFlowayPackages?: ReadonlySet<string>;
}

export const createPluginFactoryBundler = (
  options: PluginFactoryBundlerOptions,
): { readonly plugin: Plugin; readonly capture: PluginFactoryBundleCapture } => {
  const allowedHostSpecifiers = allowedHostSpecifiersForSide(options.side);
  const allowedBundledFlowayPackages = options.allowedBundledFlowayPackages ?? new Set<string>();

  const capture: PluginFactoryBundleCapture = {
    importedSymbols: {},
    exportedNames: new Set<string>(),
    hasNamespaceReexport: false,
    bundledModuleIds: [],
    emittedCss: '',
  };

  const plugin: Plugin = {
    name: `floway-plugin-factory-${options.side}`,
    enforce: 'pre',
    resolveId(source, importer) {
      if (
        source.length === 0
        || source.startsWith('.')
        || source.startsWith('/')
        || source.startsWith('\0')
        || source.startsWith('virtual:')
        || source.startsWith('#')
      ) {
        return null;
      }

      const bareSource = stripQueryAndHash(source);

      if (
        DISALLOWED_PLATFORM_SCHEMES.some(scheme => bareSource.startsWith(scheme))
        || isBuiltin(bareSource)
      ) {
        throw new Error(
          `Disallowed platform builtin import "${source}" from "${importer ?? '<entry>'}" in ${options.side} plugin bundle. `
          + 'Floway plugins must use Web Standard APIs and whitelisted host modules only.',
        );
      }

      if (allowedHostSpecifiers.has(source)) {
        return { id: source, external: true };
      }

      const pkgName = extractPackageName(bareSource);
      if (pkgName === null) return null;

      if (pkgName.startsWith('@floway-dev/')) {
        if (allowedBundledFlowayPackages.has(pkgName)) {
          return null;
        }
        throw new Error(
          `Disallowed host package import "${source}" from "${importer ?? '<entry>'}" in ${options.side} plugin bundle. `
          + `Only whitelisted ${options.side} host modules may be imported from @floway-dev/*.`,
        );
      }

      if (HOST_SHARED_PACKAGE_NAMES.has(pkgName)) {
        throw new Error(
          `Disallowed host package import "${source}" from "${importer ?? '<entry>'}" in ${options.side} plugin bundle. `
          + `"${pkgName}" is provided by the Floway host; import only whitelisted ${options.side} host specifiers `
          + 'so a second copy is never bundled into the plugin.',
        );
      }

      return null;
    },
    generateBundle(_outputOptions, bundle) {
      const chunks = Object.values(bundle).filter(item => item.type === 'chunk');
      if (chunks.length !== 1) {
        const names = chunks.map(c => c.fileName).join(', ');
        throw new Error(
          `Expected exactly 1 self-contained JS chunk for ${options.side} plugin bundle, got ${chunks.length}: ${names}`,
        );
      }

      const cssAssets = Object.values(bundle)
        .filter((item): item is Extract<typeof item, { type: 'asset' }> =>
          item.type === 'asset' && item.fileName.endsWith('.css'))
        .sort((a, b) => compareCodeUnits(a.fileName, b.fileName));
      const cssParts: string[] = [];
      for (const item of cssAssets) {
        const text = typeof item.source === 'string'
          ? item.source
          : new TextDecoder().decode(item.source);
        if (text.trim().length > 0) cssParts.push(text.trim());
      }

      const chunk = chunks[0]!;
      const transformed = transformChunkToPluginFactory(chunk.code, {
        filename: chunk.fileName,
        side: options.side,
      });
      chunk.code = transformed.code;

      capture.importedSymbols = transformed.importedSymbols;
      capture.exportedNames = transformed.exportedNames;
      capture.hasNamespaceReexport = transformed.hasNamespaceReexport;
      capture.bundledModuleIds = Object.keys(chunk.modules);
      capture.emittedCss = cssParts.join('\n');
    },
  };

  return { plugin, capture };
};
