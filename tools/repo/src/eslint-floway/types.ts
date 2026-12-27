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
