import { parseSync, Visitor } from 'oxc-parser';

const readStaticSpecifier = (
  node: {
    readonly type: string;
    readonly value?: unknown;
    readonly expressions?: readonly unknown[];
    readonly quasis?: readonly { readonly value: { readonly cooked: string | null } }[];
  },
): string | null => {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions?.length === 0 && node.quasis?.length === 1) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
};

// Audits a compiled B2-factory plugin bundle to guarantee zero residual module
// loading syntax (`import`, `export ... from`, or dynamic `import()`). Every
// host dependency must already have been rewritten to `__flowayImport(...)`.
export const auditPluginBundleJs = (source: string, filename: string): readonly string[] => {
  const issues: string[] = [];
  const parsed = parseSync(filename, source, { sourceType: 'module' });

  for (const error of parsed.errors) {
    issues.push(`Syntax error in ${filename}: ${error.message}`);
  }

  new Visitor({
    ImportDeclaration(node) {
      issues.push(`Residual static import from "${node.source.value}" in ${filename}`);
    },
    ExportAllDeclaration(node) {
      issues.push(`Residual re-export (export * from "${node.source.value}") in ${filename}`);
    },
    ExportNamedDeclaration(node) {
      if (node.source) {
        issues.push(`Residual re-export (export { ... } from "${node.source.value}") in ${filename}`);
      }
    },
    ImportExpression(node) {
      const specifier = readStaticSpecifier(node.source);
      const detail = specifier === null ? '' : ` ("${specifier}")`;
      issues.push(`Disallowed dynamic import()${detail} in ${filename}`);
    },
  }).visit(parsed.program);

  return issues;
};
