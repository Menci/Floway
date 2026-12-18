// Core Floway plugin architecture invariant:
// Plugins ALWAYS adapt to the host; the host may freely break plugin
// compatibility at any time without backwards-compatibility shims.
//
// Compiles a plugin side (`server` or `web`) into a single self-contained B2
// factory module (`export default (__flowayImport) => { ... return { ... }; }`)
// with zero residual ESM imports, re-exports, or dynamic `import()`.

import { isBuiltin } from 'node:module';

import { parseSync, Visitor } from 'oxc-parser';
import type { Plugin } from 'vite';

import { auditPluginBundleJs } from './audit.ts';
import {
  HOST_SERVER_MODULE_SPECIFIER_SET,
  HOST_WEB_MODULE_SPECIFIER_SET,
  type PluginSide,
} from '@floway-dev/gateway-plugins-shared';

const VALID_IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

interface ExportEntry {
  readonly exportedName: string;
  readonly localExpr: string;
}

type OxcNameNode =
  | { readonly type: 'Identifier'; readonly name: string }
  | { readonly type: 'Literal'; readonly value: unknown };

const readExportOrImportName = (node: OxcNameNode): string => {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  throw new Error(`Unsupported import/export name node type: ${node.type}`);
};

const extractPatternIdentifiers = (pattern: unknown, out: string[]): void => {
  if (!pattern || typeof pattern !== 'object') return;
  const node = pattern as {
    readonly type: string;
    readonly name?: string;
    readonly left?: unknown;
    readonly argument?: unknown;
    readonly properties?: readonly { readonly type: string; readonly value?: unknown; readonly argument?: unknown }[];
    readonly elements?: readonly unknown[];
  };
  switch (node.type) {
  case 'Identifier':
    if (node.name) out.push(node.name);
    break;
  case 'AssignmentPattern':
    extractPatternIdentifiers(node.left, out);
    break;
  case 'RestElement':
    extractPatternIdentifiers(node.argument, out);
    break;
  case 'ObjectPattern':
    for (const prop of node.properties ?? []) {
      if (prop.type === 'RestElement') {
        extractPatternIdentifiers(prop.argument, out);
      } else {
        extractPatternIdentifiers(prop.value, out);
      }
    }
    break;
  case 'ArrayPattern':
    for (const element of node.elements ?? []) {
      extractPatternIdentifiers(element, out);
    }
    break;
  default:
    break;
  }
};

const formatObjectProperty = (exportedName: string, localExpr: string): string => {
  if (VALID_IDENTIFIER_PATTERN.test(exportedName)) {
    return exportedName === localExpr ? exportedName : `${exportedName}: ${localExpr}`;
  }
  return `${JSON.stringify(exportedName)}: ${localExpr}`;
};

const formatDestructureBinding = (importedName: string, localName: string): string => {
  if (VALID_IDENTIFIER_PATTERN.test(importedName)) {
    return importedName === localName ? importedName : `${importedName}: ${localName}`;
  }
  return `${JSON.stringify(importedName)}: ${localName}`;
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

const extractFlowayPackageName = (specifier: string): string | null => {
  if (!specifier.startsWith('@floway-dev/')) return null;
  const parts = specifier.split('/');
  if (parts.length < 2 || !parts[1]) return null;
  return `${parts[0]}/${parts[1]}`;
};

export const allowedHostSpecifiersForSide = (side: PluginSide): ReadonlySet<string> =>
  side === 'server' ? HOST_SERVER_MODULE_SPECIFIER_SET : HOST_WEB_MODULE_SPECIFIER_SET;

export interface TransformToB2FactoryOptions {
  readonly filename: string;
  readonly side: PluginSide;
  readonly allowedHostSpecifiers?: ReadonlySet<string>;
}

export interface TransformToB2FactoryResult {
  readonly code: string;
  readonly importedSymbols: Record<string, Set<string>>;
}

export const transformChunkToB2Factory = (
  code: string,
  options: TransformToB2FactoryOptions,
): TransformToB2FactoryResult => {
  const allowedHostSpecifiers = options.allowedHostSpecifiers ?? allowedHostSpecifiersForSide(options.side);
  const parsed = parseSync(options.filename, code, { sourceType: 'module' });
  if (parsed.errors.length > 0) {
    throw new Error(
      `Failed to parse emitted ${options.side} bundle "${options.filename}": ${parsed.errors.map(e => e.message).join('; ')}`,
    );
  }

  const dynamicImportErrors: string[] = [];
  new Visitor({
    ImportExpression() {
      dynamicImportErrors.push(`Disallowed dynamic import() in ${options.side} plugin bundle "${options.filename}"`);
    },
  }).visit(parsed.program);
  if (dynamicImportErrors.length > 0) {
    throw new Error(dynamicImportErrors.join('\n'));
  }

  const modPrefix = pickUniquePrefix(code, '__flowayMod_');
  const defaultExportVar = pickUniquePrefix(code, '__flowayDefaultExport');
  let modCounter = 0;
  const nextModVar = (): string => `${modPrefix}${modCounter++}`;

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
        hoistedImports.push(`  __flowayImport(${JSON.stringify(specifier)});`);
        continue;
      }

      const defaultSpecs = statement.specifiers.filter(s => s.type === 'ImportDefaultSpecifier');
      const namespaceSpecs = statement.specifiers.filter(s => s.type === 'ImportNamespaceSpecifier');
      const namedSpecs = statement.specifiers.filter(s => s.type === 'ImportSpecifier');

      if (defaultSpecs.length === 0 && namespaceSpecs.length === 1 && namedSpecs.length === 0) {
        recordSymbol(specifier, '*');
        hoistedImports.push(`  const ${namespaceSpecs[0]!.local.name} = __flowayImport(${JSON.stringify(specifier)});`);
        continue;
      }

      if (defaultSpecs.length === 0 && namespaceSpecs.length === 0 && namedSpecs.length > 0) {
        const bindings: string[] = [];
        for (const spec of namedSpecs) {
          const importedName = readExportOrImportName(spec.imported as OxcNameNode);
          recordSymbol(specifier, importedName);
          bindings.push(formatDestructureBinding(importedName, spec.local.name));
        }
        hoistedImports.push(`  const { ${bindings.join(', ')} } = __flowayImport(${JSON.stringify(specifier)});`);
        continue;
      }

      const modVar = nextModVar();
      hoistedImports.push(`  const ${modVar} = __flowayImport(${JSON.stringify(specifier)});`);

      for (const spec of defaultSpecs) {
        recordSymbol(specifier, 'default');
        hoistedImports.push(`  const ${spec.local.name} = ${defaultInteropExpr(modVar)};`);
      }
      for (const spec of namespaceSpecs) {
        recordSymbol(specifier, '*');
        hoistedImports.push(`  const ${spec.local.name} = ${modVar};`);
      }
      if (namedSpecs.length > 0) {
        const bindings: string[] = [];
        for (const spec of namedSpecs) {
          const importedName = readExportOrImportName(spec.imported as OxcNameNode);
          recordSymbol(specifier, importedName);
          bindings.push(formatDestructureBinding(importedName, spec.local.name));
        }
        hoistedImports.push(`  const { ${bindings.join(', ')} } = ${modVar};`);
      }
      continue;
    }

    if (statement.type === 'ExportNamedDeclaration') {
      if (statement.source) {
        const specifier = statement.source.value;
        ensureAllowedHost(specifier);
        edits.push({ start: statement.start, end: statement.end, replacement: '' });
        const modVar = nextModVar();
        hoistedImports.push(`  const ${modVar} = __flowayImport(${JSON.stringify(specifier)});`);
        for (const spec of statement.specifiers) {
          const importedName = readExportOrImportName(spec.local as OxcNameNode);
          const exportedName = readExportOrImportName(spec.exported as OxcNameNode);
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
        } else if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
          exportEntries.push({ exportedName: decl.id.name, localExpr: decl.id.name });
        }
        continue;
      }

      edits.push({ start: statement.start, end: statement.end, replacement: '' });
      for (const spec of statement.specifiers) {
        const localName = readExportOrImportName(spec.local as OxcNameNode);
        const exportedName = readExportOrImportName(spec.exported as OxcNameNode);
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
      hoistedImports.push(`  const ${modVar} = __flowayImport(${JSON.stringify(specifier)});`);
      if (statement.exported) {
        exportEntries.push({
          exportedName: readExportOrImportName(statement.exported as OxcNameNode),
          localExpr: modVar,
        });
      } else {
        exportSpreads.push(`...${modVar}`);
      }
    }
  }

  const rewrittenBody = applyEdits(code, edits).trim();
  const returnParts = [
    ...exportSpreads,
    ...exportEntries.map(entry => formatObjectProperty(entry.exportedName, entry.localExpr)),
  ];

  const sections: string[] = ['export default (__flowayImport) => {'];
  if (hoistedImports.length > 0) {
    sections.push(hoistedImports.join('\n'));
  }
  if (rewrittenBody.length > 0) {
    sections.push(rewrittenBody);
  }
  sections.push(`  return { ${returnParts.join(', ')} };`);
  sections.push('};');

  const finalCode = `${sections.join('\n')}\n`;
  const auditErrors = auditPluginBundleJs(finalCode, options.filename);
  if (auditErrors.length > 0) {
    throw new Error(
      `Compiled ${options.side} plugin bundle failed residual-import audit:\n${auditErrors.join('\n')}`,
    );
  }

  return { code: finalCode, importedSymbols };
};

export interface B2FactoryBuildCapture {
  importedSymbols: Record<string, Set<string>>;
  bundledModuleIds: readonly string[];
  emittedCss: string;
}

export interface B2FactoryPluginOptions {
  readonly side: PluginSide;
  readonly allowedBundledFlowayPackages?: ReadonlySet<string>;
  readonly onCaptured?: (capture: B2FactoryBuildCapture) => void;
}

export const b2FactoryPlugin = (
  options: B2FactoryPluginOptions,
): { readonly plugin: Plugin; readonly capture: B2FactoryBuildCapture } => {
  const allowedHostSpecifiers = allowedHostSpecifiersForSide(options.side);
  const allowedBundledFlowayPackages = options.allowedBundledFlowayPackages ?? new Set<string>();

  const capture: B2FactoryBuildCapture = {
    importedSymbols: {},
    bundledModuleIds: [],
    emittedCss: '',
  };

  const plugin: Plugin = {
    name: `floway-b2-factory-${options.side}`,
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

      if (source.startsWith('node:') || source.startsWith('cloudflare:') || isBuiltin(source)) {
        throw new Error(
          `Disallowed platform builtin import "${source}" from "${importer ?? '<entry>'}" in ${options.side} plugin bundle. `
          + 'Floway plugins must use Web Standard APIs and whitelisted host modules only.',
        );
      }

      if (allowedHostSpecifiers.has(source)) {
        return { id: source, external: true };
      }

      const flowayPkg = extractFlowayPackageName(source);
      if (flowayPkg !== null) {
        if (allowedBundledFlowayPackages.has(source) || allowedBundledFlowayPackages.has(flowayPkg)) {
          return null;
        }
        throw new Error(
          `Disallowed host package import "${source}" from "${importer ?? '<entry>'}" in ${options.side} plugin bundle. `
          + `Only whitelisted ${options.side} host modules may be imported from @floway-dev/*.`,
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

      const cssParts: string[] = [];
      for (const item of Object.values(bundle)) {
        if (item.type === 'asset' && item.fileName.endsWith('.css')) {
          const text = typeof item.source === 'string'
            ? item.source
            : new TextDecoder().decode(item.source);
          if (text.trim().length > 0) cssParts.push(text.trim());
        }
      }

      const chunk = chunks[0]!;
      const transformed = transformChunkToB2Factory(chunk.code, {
        filename: chunk.fileName,
        side: options.side,
        allowedHostSpecifiers,
      });
      chunk.code = transformed.code;

      capture.importedSymbols = transformed.importedSymbols;
      capture.bundledModuleIds = Object.keys(chunk.modules);
      capture.emittedCss = cssParts.join('\n');
      options.onCaptured?.(capture);
    },
  };

  return { plugin, capture };
};
