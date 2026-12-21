// Custom ESLint rule enforcing Floway's monospace-minus-1px invariant across
// all web source files (Griffel makeStyles, inline styles, JSX className/props,
// CSS-in-TS template strings, and Monaco editor configuration).
//
// Typed structurally so `tools/` needs no dependency on `eslint`.

interface AstNode {
  type: string;
  [key: string]: unknown;
}

interface RuleContext {
  report: (descriptor: {
    node: AstNode;
    messageId: string;
    data?: Record<string, string>;
  }) => void;
}

const MONO_FONT_VALUE_RE = /fontFamilyMonospace|monospaceStack|\b(?:ui-)?monospace\b|\b(?:Meslo|Consolas|Menlo|SFMono|Courier)\b/i;
const RAW_CSS_MONO_RE = /(?:^|[;{]\s*)(?:font-family|font)\s*:[^;\n}]*(?:fontFamilyMonospace|\b(?:ui-)?monospace\b|\b(?:Meslo|Consolas|Menlo|SFMono|Courier)\b)/i;
const ARBITRARY_MONO_CLASS_RE = /^(?:[a-z0-9[\]-]+:)*!?font-\[.*(?:mono|meslo|consolas|menlo|courier|sfmono)/i;
const CONFLICTING_FONT_SIZE_CLASS_RE = /^(?:[a-z0-9[\]-]+:)*!?text-(?:xs|sm|base|lg|xl|\d+xl|fui-base\d+|\[(?:[\d.]+(?:px|rem|em|%|ch|vw|vh)|var\(--fontSize[^)]*\)|calc\([^)]+\))\])$/;
const OBSOLETE_MONO_SIZE_CLASSES = new Set(['mono-size-xs', 'mono-size-100']);
const MONO_HTML_TAGS = new Set(['code', 'kbd', 'samp', 'pre']);
const MONO_HELPER_NAMES = new Set(['monoTextStyle', 'monoEditorFont']);

const propertyName = (prop: AstNode): string | null => {
  if (prop.type !== 'Property' || prop.computed === true) return null;
  const key = prop.key as AstNode | undefined;
  if (!key) return null;
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
};

const jsxElementName = (node: AstNode): string | null => {
  if (node.type === 'JSXIdentifier' && typeof node.name === 'string') return node.name;
  return null;
};

const containsMonoFontRef = (node: AstNode | null | undefined): boolean => {
  if (!node) return false;
  switch (node.type) {
  case 'Literal':
    return typeof node.value === 'string' && MONO_FONT_VALUE_RE.test(node.value);
  case 'TemplateLiteral': {
    const quasis = (node.quasis as AstNode[] | undefined) ?? [];
    const expressions = (node.expressions as AstNode[] | undefined) ?? [];
    return quasis.some(q => {
      const value = q.value as { raw?: string; cooked?: string } | undefined;
      return MONO_FONT_VALUE_RE.test(value?.cooked ?? value?.raw ?? '');
    }) || expressions.some(expr => containsMonoFontRef(expr));
  }
  case 'Identifier':
    return typeof node.name === 'string' && MONO_FONT_VALUE_RE.test(node.name);
  case 'MemberExpression':
    return containsMonoFontRef(node.property as AstNode | undefined)
      || containsMonoFontRef(node.object as AstNode | undefined);
  case 'ConditionalExpression':
    return containsMonoFontRef(node.consequent as AstNode | undefined)
      || containsMonoFontRef(node.alternate as AstNode | undefined);
  case 'LogicalExpression':
  case 'BinaryExpression':
    return containsMonoFontRef(node.left as AstNode | undefined)
      || containsMonoFontRef(node.right as AstNode | undefined);
  case 'TSAsExpression':
  case 'TSSatisfiesExpression':
  case 'TSNonNullExpression':
    return containsMonoFontRef(node.expression as AstNode | undefined);
  default:
    return false;
  }
};

const stripCssComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '');

const collectClassTokens = (
  node: AstNode | null | undefined,
  constStrings: ReadonlyMap<string, readonly string[]>,
  out: string[],
): void => {
  if (!node) return;
  switch (node.type) {
  case 'Literal':
    if (typeof node.value === 'string') {
      for (const token of node.value.trim().split(/\s+/)) {
        if (token) out.push(token);
      }
    }
    return;
  case 'TemplateLiteral': {
    const quasis = (node.quasis as AstNode[] | undefined) ?? [];
    const expressions = (node.expressions as AstNode[] | undefined) ?? [];
    for (const q of quasis) {
      const value = q.value as { raw?: string; cooked?: string } | undefined;
      const text = value?.cooked ?? value?.raw ?? '';
      for (const token of text.trim().split(/\s+/)) {
        if (token) out.push(token);
      }
    }
    for (const expr of expressions) collectClassTokens(expr, constStrings, out);
    return;
  }
  case 'JSXExpressionContainer':
    collectClassTokens(node.expression as AstNode | undefined, constStrings, out);
    return;
  case 'Identifier':
    if (typeof node.name === 'string') {
      const resolved = constStrings.get(node.name);
      if (resolved) out.push(...resolved);
    }
    return;
  case 'ConditionalExpression':
    collectClassTokens(node.consequent as AstNode | undefined, constStrings, out);
    collectClassTokens(node.alternate as AstNode | undefined, constStrings, out);
    return;
  case 'LogicalExpression':
  case 'BinaryExpression':
    collectClassTokens(node.left as AstNode | undefined, constStrings, out);
    collectClassTokens(node.right as AstNode | undefined, constStrings, out);
    return;
  case 'ArrayExpression':
    for (const el of (node.elements as Array<AstNode | null> | undefined) ?? []) {
      collectClassTokens(el, constStrings, out);
    }
    return;
  case 'CallExpression':
    for (const arg of (node.arguments as AstNode[] | undefined) ?? []) {
      collectClassTokens(arg, constStrings, out);
    }
    return;
  case 'TSAsExpression':
  case 'TSSatisfiesExpression':
  case 'TSNonNullExpression':
    collectClassTokens(node.expression as AstNode | undefined, constStrings, out);
    return;
  }
};

const isMonospaceFontAttr = (attr: AstNode): boolean => {
  const value = attr.value as AstNode | null | undefined;
  if (!value) return false;
  if (value.type === 'Literal') return value.value === 'monospace';
  if (value.type === 'JSXExpressionContainer') {
    const expr = value.expression as AstNode | undefined;
    if (!expr) return false;
    if (expr.type === 'Literal') return expr.value === 'monospace';
    if (expr.type === 'TemplateLiteral') {
      const quasis = (expr.quasis as AstNode[] | undefined) ?? [];
      const expressions = (expr.expressions as AstNode[] | undefined) ?? [];
      if (expressions.length === 0 && quasis.length === 1) {
        const qv = quasis[0]!.value as { cooked?: string; raw?: string } | undefined;
        return (qv?.cooked ?? qv?.raw) === 'monospace';
      }
    }
  }
  return false;
};

const hasExplicitSizeProp = (opening: AstNode): boolean => {
  const attrs = (opening.attributes as AstNode[] | undefined) ?? [];
  return attrs.some(
    attr => attr.type === 'JSXAttribute'
      && (attr.name as AstNode | undefined)?.type === 'JSXIdentifier'
      && (attr.name as AstNode).name === 'size',
  );
};

const walkJsxForUnsizedText = (node: AstNode | null | undefined, onHit: (opening: AstNode) => void): void => {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'JSXOpeningElement') {
    const name = jsxElementName(node.name as AstNode);
    if (name === 'Text' && !hasExplicitSizeProp(node)) onHit(node);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object' && 'type' in item) {
          walkJsxForUnsizedText(item as AstNode, onHit);
        }
      }
    } else if (value && typeof value === 'object' && 'type' in value) {
      walkJsxForUnsizedText(value as AstNode, onHit);
    }
  }
};

const isSpreadOfMonoHelper = (prop: AstNode): boolean => {
  if (prop.type !== 'SpreadElement') return false;
  const arg = prop.argument as AstNode | undefined;
  if (arg?.type !== 'CallExpression') return false;
  const callee = arg.callee as AstNode | undefined;
  if (callee?.type === 'Identifier' && typeof callee.name === 'string') {
    return MONO_HELPER_NAMES.has(callee.name);
  }
  if (callee?.type === 'MemberExpression') {
    const memberProp = callee.property as AstNode | undefined;
    return memberProp?.type === 'Identifier' && typeof memberProp.name === 'string' && MONO_HELPER_NAMES.has(memberProp.name);
  }
  return false;
};

const isInheritLiteral = (node: AstNode | undefined): boolean =>
  node?.type === 'Literal' && node.value === 'inherit';

export const monospaceSizingRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Enforce Floway\'s monospace-minus-1px typography invariant across styles, JSX, CSS-in-TS, and Monaco editors.',
    },
    schema: [],
    messages: {
      rawFontFamily: 'Monospace text must step 1px under its proportional size. Use <code>, className="font-mono", <Text font="monospace">, or monoTextStyle(step) / monoEditorFont(step) from @floway-dev/web-winui.',
      rawCssMonospace: 'Monospace CSS declarations must step 1px under the proportional size. Interpolate monoCss(step) from @floway-dev/web-winui/css instead of declaring a raw monospace font-family.',
      overrideFontSize: 'Do not override fontSize alongside monoTextStyle() or monoEditorFont(); pass the matching proportional step argument instead.',
      rawMonacoFont: 'Configure Monaco editor fonts via ...monoEditorFont(step) from @floway-dev/web-winui rather than setting raw fontFamily or fontSize.',
      arbitraryMonoClass: 'Arbitrary monospace utility "{{token}}" bypasses the -1px monospace ramp. Use font-mono or <code>.',
      obsoleteMonoSizeClass: '"{{token}}" was removed because .font-mono now scales automatically from <Text size={...}>, control size, or parent font-size.',
      conflictingSizeClass: 'Do not combine font-size utility "{{token}}" with monospace on the same element: calc(1em - 1px) reads the parent size rather than this element\'s utility. Put the size on <Text size={...}> or on a wrapping element.',
      inlineMonoFontSize: 'Do not set inline style fontSize on a monospace element; size it through <Text size={...}>, a wrapping element, or monoTextStyle(step).',
      unsizedTableCellDescriptionText: 'TableCellLayout\'s description slot is 12px (Caption). Pass size={200} on <Text> inside description so proportional text is 12px and monospace text is 11px.',
    },
  },
  create(context: RuleContext) {
    let importsMonaco = false;
    const constStrings = new Map<string, string[]>();

    return {
      ImportDeclaration(node: AstNode) {
        const source = (node.source as AstNode | undefined)?.value;
        if (typeof source === 'string' && (source === 'monaco-editor' || source.startsWith('monaco-editor/'))) {
          importsMonaco = true;
        }
      },

      ImportExpression(node: AstNode) {
        const source = (node.source as AstNode | undefined)?.value;
        if (typeof source === 'string' && (source === 'monaco-editor' || source.startsWith('monaco-editor/'))) {
          importsMonaco = true;
        }
      },

      VariableDeclarator(node: AstNode) {
        const id = node.id as AstNode | undefined;
        const init = node.init as AstNode | undefined;
        if (id?.type !== 'Identifier' || typeof id.name !== 'string' || !init) return;
        const tokens: string[] = [];
        collectClassTokens(init, constStrings, tokens);
        if (tokens.length > 0) constStrings.set(id.name, tokens);
      },

      ObjectExpression(node: AstNode) {
        const properties = (node.properties as AstNode[] | undefined) ?? [];
        const spreadsMonoHelper = properties.some(isSpreadOfMonoHelper);

        for (const prop of properties) {
          const name = propertyName(prop);
          if (!name) continue;
          const value = prop.value as AstNode | undefined;

          if (spreadsMonoHelper && (name === 'fontSize' || name === 'font-size')) {
            context.report({ node: prop, messageId: 'overrideFontSize' });
          }

          if (name === 'fontFamily' || name === 'font-family' || name === 'font') {
            if (containsMonoFontRef(value)) {
              context.report({ node: prop, messageId: 'rawFontFamily' });
            }
          }
        }
      },

      TemplateElement(node: AstNode) {
        const value = node.value as { raw?: string; cooked?: string } | undefined;
        const text = stripCssComments(value?.cooked ?? value?.raw ?? '');
        if (RAW_CSS_MONO_RE.test(text)) {
          context.report({ node, messageId: 'rawCssMonospace' });
        }
      },

      Literal(node: AstNode) {
        if (typeof node.value !== 'string') return;
        const text = stripCssComments(node.value);
        if (RAW_CSS_MONO_RE.test(text)) {
          context.report({ node, messageId: 'rawCssMonospace' });
        }
      },

      CallExpression(node: AstNode) {
        if (!importsMonaco) return;
        const callee = node.callee as AstNode | undefined;
        if (callee?.type !== 'MemberExpression') return;
        const prop = callee.property as AstNode | undefined;
        if (prop?.type !== 'Identifier' || (prop.name !== 'create' && prop.name !== 'updateOptions')) return;

        const args = (node.arguments as AstNode[] | undefined) ?? [];
        for (const arg of args) {
          if (arg.type !== 'ObjectExpression') continue;
          const properties = (arg.properties as AstNode[] | undefined) ?? [];
          for (const entry of properties) {
            const name = propertyName(entry);
            if (name === 'fontSize' || name === 'fontFamily') {
              context.report({ node: entry, messageId: 'rawMonacoFont' });
            }
          }
        }
      },

      JSXOpeningElement(node: AstNode) {
        const tagName = jsxElementName(node.name as AstNode);
        const attributes = (node.attributes as AstNode[] | undefined) ?? [];

        const classTokens: string[] = [];
        let hasFontMonospaceProp = false;
        let styleObject: AstNode | null = null;
        let descriptionAttr: AstNode | null = null;

        for (const attr of attributes) {
          if (attr.type !== 'JSXAttribute') continue;
          const attrName = (attr.name as AstNode | undefined)?.type === 'JSXIdentifier'
            ? String((attr.name as AstNode).name)
            : null;
          if (!attrName) continue;

          if (attrName === 'className') {
            collectClassTokens(attr.value as AstNode | undefined, constStrings, classTokens);
          } else if (attrName === 'font' && isMonospaceFontAttr(attr)) {
            hasFontMonospaceProp = true;
          } else if (attrName === 'style') {
            const v = attr.value as AstNode | undefined;
            if (v?.type === 'JSXExpressionContainer' && (v.expression as AstNode | undefined)?.type === 'ObjectExpression') {
              styleObject = v.expression as AstNode;
            }
          } else if (attrName === 'description' && tagName === 'TableCellLayout') {
            descriptionAttr = attr;
          }
        }

        for (const token of classTokens) {
          if (ARBITRARY_MONO_CLASS_RE.test(token)) {
            context.report({ node, messageId: 'arbitraryMonoClass', data: { token } });
          } else if (OBSOLETE_MONO_SIZE_CLASSES.has(token)) {
            context.report({ node, messageId: 'obsoleteMonoSizeClass', data: { token } });
          }
        }

        const isMonoElement = (tagName !== null && MONO_HTML_TAGS.has(tagName))
          || hasFontMonospaceProp
          || classTokens.includes('font-mono')
          || classTokens.includes('mono-display');

        if (isMonoElement) {
          for (const token of classTokens) {
            if (CONFLICTING_FONT_SIZE_CLASS_RE.test(token)) {
              context.report({ node, messageId: 'conflictingSizeClass', data: { token } });
            }
          }

          if (styleObject) {
            const props = (styleObject.properties as AstNode[] | undefined) ?? [];
            for (const prop of props) {
              const name = propertyName(prop);
              if (name === 'fontSize' && !isInheritLiteral(prop.value as AstNode | undefined)) {
                context.report({ node: prop, messageId: 'inlineMonoFontSize' });
              }
            }
          }
        }

        if (descriptionAttr) {
          walkJsxForUnsizedText(descriptionAttr.value as AstNode | undefined, textOpening => {
            context.report({ node: textOpening, messageId: 'unsizedTableCellDescriptionText' });
          });
        }
      },
    };
  },
};

export const monospaceEslintPlugin = {
  meta: {
    name: 'floway',
  },
  rules: {
    'monospace-sizing': monospaceSizingRule,
  },
};

export default monospaceEslintPlugin;
