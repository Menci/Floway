// Custom ESLint rule enforcing Floway's WinUI SettingsRow structural contracts:
// 1. SettingsCard / SettingsExpander / SettingsExpanderItem action slots own
//    their control width via `--floway-settings-control-width` (200px) and
//    `SETTINGS_CONTROL_WIDTH_CLASS`; call sites must not hardcode pixel widths.
// 2. SettingsExpander header `action` holds a single control or read-only value
//    per CommunityToolkit SettingsExpander, never a multi-element cluster.
// 3. Settings row `description` uses plain secondary text, never StatusBadge.

import { type AstNode, type RuleContext } from './types.ts';

const SETTINGS_ROW_COMPONENTS = new Set([
  'SettingsCard',
  'SettingsExpander',
  'SettingsExpanderItem',
]);

const HARDCODED_ACTION_WIDTH_RE = /(?:^|\s)!?(?:min-)?w-\[(?:\d+(?:\.\d+)?(?:px|rem|em)|var\(--floway-select-min-width[^\]]*)\](?=\s|$)/;

const unwrapTsExpr = (node: AstNode | undefined): AstNode | undefined => {
  let current = node;
  while (
    current
    && (current.type === 'TSAsExpression'
      || current.type === 'TSSatisfiesExpression'
      || current.type === 'TSNonNullExpression'
      || current.type === 'ParenthesizedExpression')
  ) {
    current = current.expression as AstNode | undefined;
  }
  return current;
};

const jsxElementName = (node: AstNode | undefined): string | null => {
  if (!node) return null;
  if (node.type === 'JSXIdentifier' && typeof node.name === 'string') return node.name;
  return null;
};

const findJsxAttribute = (opening: AstNode, attrName: string): AstNode | null => {
  const attrs = (opening.attributes as AstNode[] | undefined) ?? [];
  for (const attr of attrs) {
    if (attr.type !== 'JSXAttribute') continue;
    const name = attr.name as AstNode | undefined;
    if (name?.type === 'JSXIdentifier' && name.name === attrName) return attr;
  }
  return null;
};

const visitSubtree = (root: AstNode | undefined, visitor: (node: AstNode) => void): void => {
  if (!root || typeof root !== 'object') return;
  const stack: AstNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    visitor(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent' || key === 'loc' || key === 'range' || value === null || value === undefined) continue;
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i -= 1) {
          const item = value[i];
          if (item && typeof item === 'object' && typeof (item as AstNode).type === 'string') {
            stack.push(item as AstNode);
          }
        }
      } else if (typeof value === 'object' && typeof (value as AstNode).type === 'string') {
        stack.push(value as AstNode);
      }
    }
  }
};

const collectStringLiterals = (
  expr: AstNode | undefined,
  constStrings: ReadonlyMap<string, string>,
): string[] => {
  const node = unwrapTsExpr(expr);
  if (!node) return [];
  if (node.type === 'Literal' && typeof node.value === 'string') return [node.value];
  if (node.type === 'Identifier' && typeof node.name === 'string') {
    const resolved = constStrings.get(node.name);
    return resolved === undefined ? [] : [resolved];
  }
  if (node.type === 'TemplateLiteral') {
    const out: string[] = [];
    for (const quasi of (node.quasis as AstNode[] | undefined) ?? []) {
      const cooked = (quasi.value as { cooked?: string | null } | undefined)?.cooked;
      if (typeof cooked === 'string') out.push(cooked);
    }
    for (const sub of (node.expressions as AstNode[] | undefined) ?? []) {
      out.push(...collectStringLiterals(sub, constStrings));
    }
    return out;
  }
  if (node.type === 'ConditionalExpression') {
    return [
      ...collectStringLiterals(node.consequent as AstNode | undefined, constStrings),
      ...collectStringLiterals(node.alternate as AstNode | undefined, constStrings),
    ];
  }
  if (node.type === 'LogicalExpression') {
    return [
      ...collectStringLiterals(node.left as AstNode | undefined, constStrings),
      ...collectStringLiterals(node.right as AstNode | undefined, constStrings),
    ];
  }
  if (node.type === 'CallExpression') {
    const out: string[] = [];
    for (const arg of (node.arguments as AstNode[] | undefined) ?? []) {
      out.push(...collectStringLiterals(arg, constStrings));
    }
    return out;
  }
  return [];
};

const meaningfulJsxChildren = (children: readonly AstNode[] | undefined): AstNode[] => {
  if (!children) return [];
  return children.filter(child => {
    if (child.type === 'JSXText') {
      return typeof child.value === 'string' && child.value.trim() !== '';
    }
    if (child.type === 'JSXExpressionContainer') {
      const expr = child.expression as AstNode | undefined;
      return expr !== undefined && expr.type !== 'JSXEmptyExpression';
    }
    return true;
  });
};

const collectRenderBranches = (expr: AstNode | undefined): AstNode[] => {
  const node = unwrapTsExpr(expr);
  if (!node) return [];
  if (node.type === 'ConditionalExpression') {
    return [
      ...collectRenderBranches(node.consequent as AstNode | undefined),
      ...collectRenderBranches(node.alternate as AstNode | undefined),
    ];
  }
  if (node.type === 'LogicalExpression' && (node.operator === '&&' || node.operator === '||' || node.operator === '??')) {
    return collectRenderBranches(node.right as AstNode | undefined);
  }
  return [node];
};

const isCompositeExpanderActionNode = (node: AstNode): boolean => {
  if (node.type === 'JSXFragment') {
    return meaningfulJsxChildren(node.children as AstNode[] | undefined).length > 1;
  }
  if (node.type !== 'JSXElement') return false;
  const opening = node.openingElement as AstNode | undefined;
  const tag = jsxElementName(opening?.name as AstNode | undefined);
  // Only inspect host container elements (`div`, `span`, etc.); custom
  // components such as `SettingsSwitch` own their own internal structure.
  if (tag === null || !/^[a-z]/.test(tag)) return false;
  const children = meaningfulJsxChildren(node.children as AstNode[] | undefined);
  const elementChildren = children.filter(
    child =>
      child.type === 'JSXElement'
      || child.type === 'JSXFragment'
      || child.type === 'JSXExpressionContainer',
  );
  return elementChildren.length > 1;
};

const extractAttributeExpr = (attr: AstNode): AstNode | undefined => {
  const value = attr.value as AstNode | undefined;
  if (!value) return undefined;
  if (value.type === 'JSXExpressionContainer') return value.expression as AstNode | undefined;
  return value;
};

const nodeContainsStatusBadge = (root: AstNode | undefined): boolean => {
  let found = false;
  visitSubtree(root, node => {
    if (found) return;
    if (node.type === 'JSXOpeningElement' && jsxElementName(node.name as AstNode | undefined) === 'StatusBadge') {
      found = true;
    }
  });
  return found;
};

export const settingsRowContractRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Enforce Floway WinUI SettingsCard and SettingsExpander slot contracts (component-owned action widths, single-control expander headers, and plain-text descriptions without StatusBadge).',
    },
    schema: [],
    messages: {
      actionWidth: 'Do not hardcode pixel widths inside SettingsCard, SettingsExpander, or SettingsExpanderItem action slots. Rely on SettingsCard\'s unified control width or export SETTINGS_CONTROL_WIDTH_CLASS.',
      expanderCompositeAction: 'SettingsExpander header `action` must hold a single control or read-only readout, matching CommunityToolkit SettingsExpander. Move secondary actions into SettingsExpanderItem rows.',
      statusBadgeInDescription: 'Do not render StatusBadge inside a SettingsCard, SettingsExpander, or SettingsExpanderItem description. Use plain secondary Text metadata per Windows 11 Settings conventions.',
    },
  },
  create(context: RuleContext) {
    const constStrings = new Map<string, string>();
    const localBadgeComponents = new Set<string>();
    const reported = new WeakSet<AstNode>();

    const reportOnce = (node: AstNode, messageId: string): void => {
      if (reported.has(node)) return;
      reported.add(node);
      context.report({ node, messageId });
    };

    return {
      Program(program: AstNode) {
        const body = (program.body as AstNode[] | undefined) ?? [];
        for (const stmt of body) {
          const decl = stmt.type === 'ExportNamedDeclaration'
            ? (stmt.declaration as AstNode | undefined)
            : stmt;
          if (!decl) continue;
          if (decl.type === 'VariableDeclaration') {
            for (const item of (decl.declarations as AstNode[] | undefined) ?? []) {
              const id = item.id as AstNode | undefined;
              const init = unwrapTsExpr(item.init as AstNode | undefined);
              if (id?.type !== 'Identifier' || typeof id.name !== 'string' || !init) continue;
              if (init.type === 'Literal' && typeof init.value === 'string') {
                constStrings.set(id.name, init.value);
              } else if (
                (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')
                && /^[A-Z]/.test(id.name)
                && nodeContainsStatusBadge(init)
              ) {
                localBadgeComponents.add(id.name);
              }
            }
          } else if (decl.type === 'FunctionDeclaration') {
            const id = decl.id as AstNode | undefined;
            if (id?.type === 'Identifier' && typeof id.name === 'string' && /^[A-Z]/.test(id.name) && nodeContainsStatusBadge(decl)) {
              localBadgeComponents.add(id.name);
            }
          }
        }
      },

      JSXOpeningElement(opening: AstNode) {
        const componentName = jsxElementName(opening.name as AstNode | undefined);
        if (componentName === null || !SETTINGS_ROW_COMPONENTS.has(componentName)) return;

        const actionAttr = findJsxAttribute(opening, 'action');
        if (actionAttr) {
          const actionExpr = extractAttributeExpr(actionAttr);

          // 1. Disallow hardcoded pixel widths inside action slots.
          visitSubtree(actionExpr, node => {
            if (node.type !== 'JSXAttribute') return;
            const attrName = (node.name as AstNode | undefined)?.name;
            if (attrName !== 'className') return;
            const strings = collectStringLiterals(extractAttributeExpr(node), constStrings);
            if (strings.some(str => HARDCODED_ACTION_WIDTH_RE.test(str))) {
              reportOnce(node, 'actionWidth');
            }
          });

          // 2. Disallow multi-element composite clusters in SettingsExpander header action.
          if (componentName === 'SettingsExpander') {
            for (const branch of collectRenderBranches(actionExpr)) {
              if (isCompositeExpanderActionNode(branch)) {
                reportOnce(branch, 'expanderCompositeAction');
              }
            }
          }
        }

        // 3. Disallow StatusBadge inside settings row description (directly or via local helper component).
        const descriptionAttr = findJsxAttribute(opening, 'description');
        if (descriptionAttr) {
          const descExpr = extractAttributeExpr(descriptionAttr);
          visitSubtree(descExpr, node => {
            if (node.type !== 'JSXOpeningElement') return;
            const tag = jsxElementName(node.name as AstNode | undefined);
            if (tag === 'StatusBadge' || (tag !== null && localBadgeComponents.has(tag))) {
              reportOnce(node, 'statusBadgeInDescription');
            }
          });
        }
      },
    };
  },
};
