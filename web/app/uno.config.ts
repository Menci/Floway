import { parseSync } from 'oxc-parser';
import { defineConfig, presetWind3, type Extractor } from 'unocss';

import { flowayUnoConfigBase } from '@floway-dev/web-winui/unocss-config';

const CLASS_IDENT_RE = /class(?:name|es)?$/i;
const WHITESPACE_RE = /\s+/;

type AstNode = Record<string, unknown>;

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === 'object' && value !== null && typeof (value as AstNode).type === 'string';

const walkChildren = (node: AstNode, visit: (child: AstNode) => void, skipKeys?: ReadonlySet<string>): void => {
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || skipKeys?.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isAstNode(item)) visit(item);
      }
    } else if (isAstNode(value)) {
      visit(value);
    }
  }
};

// Extract UnoCSS utility candidates only from class-bearing AST positions
// (`className` / `*ClassName` / `*Class` JSX attributes and object properties,
// `mergeClasses`, `*.classList.*`, `*.itemProps`, and `*Class`/`*_CLASS`
// bindings), transitively following local identifier bindings in the same file.
// Scanning raw source with the default split extractor emits dozens of false
// positives from prose comments, Griffel `makeStyles` values, event names
// (`'blur'`, `'resize'`), ARIA roles (`'tab'`, `'table'`), and metrics keys
// (`'p50'`, `'p95'`, `'p99'`).
const extractClassCandidates = (code: string, id: string | undefined): Set<string> => {
  const filename = id !== undefined && /\.[cm]?[jt]sx?$/.test(id) ? id : 'source.tsx';
  const parsed = parseSync(filename, code);
  const program = parsed.program as unknown as AstNode;

  const bindings = new Map<string, AstNode[]>();
  const indexBindings = (node: AstNode): void => {
    if (node.type === 'VariableDeclarator' && isAstNode(node.id) && node.id.type === 'Identifier' && typeof node.id.name === 'string' && isAstNode(node.init)) {
      const list = bindings.get(node.id.name) ?? [];
      list.push(node.init);
      bindings.set(node.id.name, list);
    } else if (node.type === 'FunctionDeclaration' && isAstNode(node.id) && node.id.type === 'Identifier' && typeof node.id.name === 'string' && isAstNode(node.body)) {
      const list = bindings.get(node.id.name) ?? [];
      list.push(node.body);
      bindings.set(node.id.name, list);
    }
    walkChildren(node, indexBindings);
  };
  indexBindings(program);

  const tokens = new Set<string>();
  const visitedBindings = new Set<string>();
  const addClasses = (raw: string): void => {
    for (const part of raw.split(WHITESPACE_RE)) {
      if (part.length > 0) tokens.add(part);
    }
  };

  const EXPR_SKIP_KEYS = new Set(['params', 'typeAnnotation', 'typeParameters', 'returnType']);

  const collectExpr = (node: AstNode | undefined): void => {
    if (!node) return;
    switch (node.type) {
    case 'Literal':
      if (typeof node.value === 'string') addClasses(node.value);
      return;
    case 'TemplateElement':
      if (typeof node.value === 'object' && node.value !== null && typeof (node.value as { cooked?: unknown }).cooked === 'string') {
        addClasses((node.value as { cooked: string }).cooked);
      }
      return;
    case 'Identifier':
      if (typeof node.name === 'string' && !visitedBindings.has(node.name)) {
        visitedBindings.add(node.name);
        const defs = bindings.get(node.name);
        if (defs) {
          for (const def of defs) collectExpr(def);
        }
      }
      return;
    case 'ConditionalExpression':
      if (isAstNode(node.consequent)) collectExpr(node.consequent);
      if (isAstNode(node.alternate)) collectExpr(node.alternate);
      return;
    case 'IfStatement':
      if (isAstNode(node.consequent)) collectExpr(node.consequent);
      if (isAstNode(node.alternate)) collectExpr(node.alternate);
      return;
    case 'SwitchStatement':
      if (Array.isArray(node.cases)) {
        for (const switchCase of node.cases) {
          if (isAstNode(switchCase) && Array.isArray(switchCase.consequent)) {
            for (const stmt of switchCase.consequent) {
              if (isAstNode(stmt)) collectExpr(stmt);
            }
          }
        }
      }
      return;
    case 'LogicalExpression':
      if (node.operator === '&&') {
        if (isAstNode(node.right)) collectExpr(node.right);
      } else {
        if (isAstNode(node.left)) collectExpr(node.left);
        if (isAstNode(node.right)) collectExpr(node.right);
      }
      return;
    case 'BinaryExpression':
      return;
    case 'Property':
      if (isAstNode(node.value)) collectExpr(node.value);
      return;
    case 'AssignmentExpression':
      if (isAstNode(node.right)) collectExpr(node.right);
      return;
    case 'MemberExpression':
      if (isAstNode(node.object)) collectExpr(node.object);
      return;
    case 'CallExpression': {
      const callee = isAstNode(node.callee) ? node.callee : undefined;
      if (callee?.type === 'Identifier' && typeof callee.name === 'string') {
        if (callee.name === 'mergeClasses' && Array.isArray(node.arguments)) {
          for (const arg of node.arguments) {
            if (isAstNode(arg)) collectExpr(arg);
          }
          return;
        }
        collectExpr(callee);
      }
      return;
    }
    default:
      walkChildren(node, collectExpr, EXPR_SKIP_KEYS);
    }
  };

  const walk = (node: AstNode): void => {
    if (node.type === 'JSXAttribute' && isAstNode(node.name) && node.name.type === 'JSXIdentifier' && typeof node.name.name === 'string' && CLASS_IDENT_RE.test(node.name.name)) {
      if (isAstNode(node.value)) collectExpr(node.value);
      return;
    }
    if (node.type === 'Property' && node.computed !== true && isAstNode(node.key)) {
      const keyName = node.key.type === 'Identifier' && typeof node.key.name === 'string'
        ? node.key.name
        : node.key.type === 'Literal' && typeof node.key.value === 'string'
          ? node.key.value
          : '';
      if (CLASS_IDENT_RE.test(keyName)) {
        if (isAstNode(node.value)) collectExpr(node.value);
        return;
      }
    }
    if (node.type === 'CallExpression' && isAstNode(node.callee) && Array.isArray(node.arguments)) {
      const callee = node.callee;
      if (callee.type === 'Identifier' && callee.name === 'mergeClasses') {
        for (const arg of node.arguments) {
          if (isAstNode(arg)) collectExpr(arg);
        }
        return;
      }
      if (callee.type === 'MemberExpression' && isAstNode(callee.property) && callee.property.type === 'Identifier') {
        const propName = callee.property.name;
        const isClassListCall = isAstNode(callee.object)
          && callee.object.type === 'MemberExpression'
          && isAstNode(callee.object.property)
          && callee.object.property.name === 'classList';
        if (propName === 'itemProps' || isClassListCall) {
          for (const arg of node.arguments) {
            if (isAstNode(arg)) collectExpr(arg);
          }
          return;
        }
      }
    }
    if (node.type === 'VariableDeclarator' && isAstNode(node.id) && node.id.type === 'Identifier' && typeof node.id.name === 'string' && CLASS_IDENT_RE.test(node.id.name)) {
      if (isAstNode(node.init)) collectExpr(node.init);
      return;
    }
    if (node.type === 'FunctionDeclaration' && isAstNode(node.id) && node.id.type === 'Identifier' && typeof node.id.name === 'string' && CLASS_IDENT_RE.test(node.id.name)) {
      if (isAstNode(node.body)) collectExpr(node.body);
      return;
    }
    walkChildren(node, walk);
  };

  walk(program);
  return tokens;
};

const astClassExtractor: Extractor = {
  name: 'floway-ast-class-extractor',
  extract({ code, id }) {
    return extractClassCandidates(code, id);
  },
};

const isProduction = process.env.NODE_ENV === 'production';

export default defineConfig({
  presets: [
    // Every utility used by this app emits direct CSS declarations without
    // `--un-*` custom properties, so the universal 45-variable preflight on
    // `*, ::before, ::after, ::backdrop` is omitted.
    presetWind3({ preflight: false }),
  ],
  ...flowayUnoConfigBase,
  extractorDefault: false,
  extractors: [astClassExtractor],
  shortcuts: {
    ...flowayUnoConfigBase.shortcuts,
    // A route's own content region. `min-w-0` alone lets the region shrink but
    // leaves its single column at `auto`, which grows to the widest child's
    // min-content — one long message bar then pushes the whole page past the
    // viewport. The explicit track floors that column at zero.
    'dashboard-page': 'grid gap-[18px] min-w-0 grid-cols-[minmax(0,1fr)]',
  },
  // The PostCSS integration reads these globs itself and never sees the module
  // graph, so a class only ships if a file here spells it out. It also applies
  // no source-level transformers: utilities must appear verbatim in the source,
  // not as variant groups.
  //
  // `tinyglobby` (used by `@unocss/postcss`) normalizes files under `cwd`
  // (`web/app`) to `src/...`, so `../*/src/**` only scans sibling `web/*`
  // packages and never duplicates `web/app`. Never add `!../app/**`: relative
  // to `cwd` that normalizes to `**` and excludes all of `web/app/src`.
  content: {
    filesystem: [
      'src/**/*.{ts,tsx}',
      '../*/src/**/*.{ts,tsx}',
      '../../upstreams/*/web/src/**/*.{ts,tsx}',
      '!src/**/*.css.ts',
      '!../*/src/**/*.css.ts',
      '!../../upstreams/*/web/src/**/*.css.ts',
      '!src/i18n/locales/**',
      '!../*/src/locales/**',
      '!../../upstreams/*/web/src/locales/**',
      '!../winui/src/unocss-config.ts',
      '!../winui/src/winui/**',
      ...(isProduction ? ['!src/routes/dashboard-winui-gallery.tsx'] : []),
    ],
  },
});
