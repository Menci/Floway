// Minimal structural AST and ESLint rule-context types shared by Floway's
// custom Oxlint JS rules so `tools/` needs no dependency on `eslint`.

export interface AstNode {
  type: string;
  [key: string]: unknown;
}

export interface RuleContext {
  report: (descriptor: {
    node: AstNode;
    messageId: string;
    data?: Record<string, string>;
  }) => void;
}

export const propertyName = (prop: AstNode): string | null => {
  if (prop.type !== 'Property' || prop.computed === true) return null;
  const key = prop.key as AstNode | undefined;
  if (!key) return null;
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
};

export const unwrapTsExpr = (node: AstNode | null | undefined): AstNode | undefined => {
  let current = node ?? undefined;
  while (
    current
    && (current.type === 'TSAsExpression'
      || current.type === 'TSSatisfiesExpression'
      || current.type === 'TSNonNullExpression')
  ) {
    current = current.expression as AstNode | undefined;
  }
  return current;
};

export const jsxElementName = (node: AstNode): string | null =>
  node.type === 'JSXIdentifier' && typeof node.name === 'string' ? node.name : null;

export const visitSubtree = (root: AstNode | null | undefined, visitor: (node: AstNode) => void): void => {
  if (!root) return;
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

export const collectClassTokens = (
  expr: AstNode | null | undefined,
  constStrings: ReadonlyMap<string, readonly string[]>,
  out: string[],
): void => {
  const node = unwrapTsExpr(expr);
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
    for (const quasi of node.quasis as AstNode[]) {
      const text = (quasi.value as { cooked: string }).cooked;
      for (const token of text.trim().split(/\s+/)) {
        if (token) out.push(token);
      }
    }
    for (const sub of node.expressions as AstNode[]) collectClassTokens(sub, constStrings, out);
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
    for (const el of node.elements as Array<AstNode | null>) {
      collectClassTokens(el, constStrings, out);
    }
    return;
  case 'CallExpression':
    for (const arg of node.arguments as AstNode[]) {
      collectClassTokens(arg, constStrings, out);
    }
    return;
  }
};
