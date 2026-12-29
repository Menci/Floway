import { collectClassTokens, jsxElementName, unwrapTsExpr, visitSubtree, type AstNode, type RuleContext } from './types.ts';

const SETTINGS_ROW_COMPONENTS = new Set([
  'SettingsCard',
  'SettingsExpander',
  'SettingsExpanderItem',
]);

const HARDCODED_ACTION_WIDTH_RE = /^!?(?:(?:min|max)-)?w-\[(?:(?:\d+(?:\.\d+)?(?:px|rem|em))|(?:min|max|clamp|calc)\([^[\]]*\d+(?:\.\d+)?(?:px|rem|em)[^[\]]*\)|var\(--floway-select-min-width[^\]]*)\]$/;
const HARDCODED_STYLE_WIDTH_RE = /(?:\d+(?:\.\d+)?(?:px|rem|em)|--floway-select-min-width)/;
const WIDTH_STYLE_PROPS = new Set(['width', 'minWidth', 'maxWidth']);

const propertyKeyName = (key: AstNode): string | null => {
  if (key.type === 'Identifier') return key.name as string;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
};

const styleObjectHasHardcodedWidth = (obj: AstNode | undefined): boolean => {
  if (obj?.type !== 'ObjectExpression') return false;
  for (const prop of obj.properties as AstNode[]) {
    if (prop.type !== 'Property' || prop.computed) continue;
    const key = propertyKeyName(prop.key as AstNode);
    if (key === null || !WIDTH_STYLE_PROPS.has(key)) continue;
    const val = unwrapTsExpr(prop.value as AstNode | undefined);
    if (!val) continue;
    if (val.type === 'Literal') {
      if (typeof val.value === 'number' && val.value > 0) return true;
      if (typeof val.value === 'string' && HARDCODED_STYLE_WIDTH_RE.test(val.value)) return true;
    } else if (val.type === 'TemplateLiteral') {
      const quasis = val.quasis as AstNode[];
      if (quasis.some(q => HARDCODED_STYLE_WIDTH_RE.test((q.value as { raw: string }).raw))) return true;
    }
  }
  return false;
};

const findJsxAttribute = (opening: AstNode, attrName: string): AstNode | null => {
  for (const attr of opening.attributes as AstNode[]) {
    if (attr.type !== 'JSXAttribute') continue;
    const name = attr.name as AstNode;
    if (name.type === 'JSXIdentifier' && name.name === attrName) return attr;
  }
  return null;
};

const meaningfulJsxChildren = (children: readonly AstNode[]): AstNode[] =>
  children.filter(child => {
    if (child.type === 'JSXText') return (child.value as string).trim() !== '';
    if (child.type === 'JSXExpressionContainer') {
      return (child.expression as AstNode).type !== 'JSXEmptyExpression';
    }
    return true;
  });

const collectRenderBranches = (expr: AstNode | undefined): AstNode[] => {
  const node = unwrapTsExpr(expr);
  if (!node) return [];
  if (node.type === 'ConditionalExpression') {
    return [
      ...collectRenderBranches(node.consequent as AstNode | undefined),
      ...collectRenderBranches(node.alternate as AstNode | undefined),
    ];
  }
  if (node.type === 'LogicalExpression') {
    if (node.operator === '&&') return collectRenderBranches(node.right as AstNode | undefined);
    return [
      ...collectRenderBranches(node.left as AstNode | undefined),
      ...collectRenderBranches(node.right as AstNode | undefined),
    ];
  }
  return [node];
};

const isCompositeExpanderActionNode = (node: AstNode): boolean => {
  if (node.type === 'JSXFragment') {
    return meaningfulJsxChildren(node.children as AstNode[]).length > 1;
  }
  if (node.type !== 'JSXElement') return false;
  const opening = node.openingElement as AstNode;
  const tag = jsxElementName(opening.name as AstNode);
  // Only inspect host container elements (`div`, `span`, etc.); custom
  // components such as `SettingsSwitch` own their own internal structure.
  if (tag === null || !/^[a-z]/.test(tag)) return false;
  const children = meaningfulJsxChildren(node.children as AstNode[]);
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
    if (node.type === 'JSXOpeningElement' && jsxElementName(node.name as AstNode) === 'StatusBadge') {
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
      actionWidth: 'Do not hardcode width styles, width utilities, or legacy --floway-select-min-width overrides inside SettingsCard, SettingsExpander, or SettingsExpanderItem action slots. Rely on SettingsCard\'s unified control width or use SETTINGS_CONTROL_WIDTH_CLASS / SETTINGS_READOUT_MAX_WIDTH_CLASS.',
      expanderCompositeAction: 'SettingsExpander header `action` must hold a single control or read-only readout, matching CommunityToolkit SettingsExpander. Move secondary actions into SettingsExpanderItem rows.',
      statusBadgeInDescription: 'Do not render StatusBadge inside a SettingsCard, SettingsExpander, or SettingsExpanderItem description. Use plain secondary Text metadata per Windows 11 Settings conventions.',
    },
  },
  create(context: RuleContext) {
    const constStrings = new Map<string, string[]>();
    const widthStyleKeys = new Set<string>();
    const localBadgeComponents = new Set<string>();
    const reported = new WeakSet<AstNode>();

    const reportOnce = (node: AstNode, messageId: string): void => {
      if (reported.has(node)) return;
      reported.add(node);
      context.report({ node, messageId });
    };

    return {
      Program(program: AstNode) {
        for (const stmt of program.body as AstNode[]) {
          const decl = stmt.type === 'ExportNamedDeclaration'
            ? (stmt.declaration as AstNode | undefined)
            : stmt;
          if (!decl) continue;
          if (decl.type === 'VariableDeclaration') {
            for (const item of decl.declarations as AstNode[]) {
              const id = item.id as AstNode;
              const init = unwrapTsExpr(item.init as AstNode | undefined);
              if (id.type !== 'Identifier' || !init) continue;
              const name = id.name as string;
              if (init.type === 'Literal' && typeof init.value === 'string') {
                const tokens = init.value.trim().split(/\s+/).filter(Boolean);
                if (tokens.length > 0) constStrings.set(name, tokens);
              } else if (
                init.type === 'CallExpression'
                && (init.callee as AstNode).type === 'Identifier'
                && (init.callee as AstNode).name === 'makeStyles'
              ) {
                const stylesArg = unwrapTsExpr((init.arguments as AstNode[])[0]);
                if (stylesArg?.type === 'ObjectExpression') {
                  for (const prop of stylesArg.properties as AstNode[]) {
                    if (prop.type !== 'Property' || prop.computed) continue;
                    const key = propertyKeyName(prop.key as AstNode);
                    if (key !== null && styleObjectHasHardcodedWidth(unwrapTsExpr(prop.value as AstNode | undefined))) {
                      widthStyleKeys.add(key);
                    }
                  }
                }
              } else if (
                (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')
                && /^[A-Z]/.test(name)
                && nodeContainsStatusBadge(init)
              ) {
                localBadgeComponents.add(name);
              }
            }
          } else if (decl.type === 'FunctionDeclaration') {
            const name = (decl.id as AstNode).name as string;
            if (/^[A-Z]/.test(name) && nodeContainsStatusBadge(decl)) {
              localBadgeComponents.add(name);
            }
          }
        }
      },

      JSXOpeningElement(opening: AstNode) {
        const componentName = jsxElementName(opening.name as AstNode);
        if (componentName === null || !SETTINGS_ROW_COMPONENTS.has(componentName)) return;

        const actionAttr = findJsxAttribute(opening, 'action');
        if (actionAttr) {
          const actionExpr = extractAttributeExpr(actionAttr);

          visitSubtree(actionExpr, node => {
            if (node.type !== 'JSXAttribute') return;
            const attrName = (node.name as AstNode).name;
            if (attrName !== 'className') return;
            const attrExpr = extractAttributeExpr(node);
            const tokens: string[] = [];
            collectClassTokens(attrExpr, constStrings, tokens);
            if (tokens.some(token => HARDCODED_ACTION_WIDTH_RE.test(token))) {
              reportOnce(node, 'actionWidth');
              return;
            }
            if (widthStyleKeys.size > 0) {
              visitSubtree(attrExpr, inner => {
                if (
                  inner.type === 'MemberExpression'
                  && !inner.computed
                  && (inner.property as AstNode).type === 'Identifier'
                  && widthStyleKeys.has((inner.property as AstNode).name as string)
                ) {
                  reportOnce(node, 'actionWidth');
                }
              });
            }
          });

          if (componentName === 'SettingsExpander') {
            for (const branch of collectRenderBranches(actionExpr)) {
              if (isCompositeExpanderActionNode(branch)) {
                reportOnce(branch, 'expanderCompositeAction');
              }
            }
          }
        }

        const descriptionAttr = findJsxAttribute(opening, 'description');
        if (descriptionAttr) {
          const descExpr = extractAttributeExpr(descriptionAttr);
          visitSubtree(descExpr, node => {
            if (node.type !== 'JSXOpeningElement') return;
            const tag = jsxElementName(node.name as AstNode);
            if (tag === 'StatusBadge' || (tag !== null && localBadgeComponents.has(tag))) {
              reportOnce(node, 'statusBadgeInDescription');
            }
          });
        }
      },
    };
  },
};
