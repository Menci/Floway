import type { AstNode, RuleContext } from './types.ts';

const WEB_LIB_MODULE = '@floway-dev/web-lib';
const FORBIDDEN_IMPORTS = new Set(['shortDate', 'relativeTime']);

const importedNameOf = (specifier: AstNode): string | null => {
  const imported = specifier.imported as AstNode | undefined;
  if (!imported) return null;
  if (imported.type === 'Identifier' && typeof imported.name === 'string') return imported.name;
  if (imported.type === 'Literal' && typeof imported.value === 'string') return imported.value;
  return null;
};

const exportedNameOf = (specifier: AstNode): string | null => {
  const local = specifier.local as AstNode | undefined;
  if (!local) return null;
  if (local.type === 'Identifier' && typeof local.name === 'string') return local.name;
  if (local.type === 'Literal' && typeof local.value === 'string') return local.value;
  return null;
};

export const adaptiveTimeContractRule = {
  meta: {
    type: 'problem' as const,
    docs: {
      description: 'Route user-facing timestamps through <AdaptiveTime>, adaptiveTime/adaptiveTimeParts, or shortDateRange rather than raw shortDate/relativeTime or hand-rolled <time> elements.',
    },
    schema: [],
    messages: {
      forbiddenFormatter: 'Do not import `{{name}}` directly from `@floway-dev/web-lib` in UI code. Use `<AdaptiveTime>` from `@floway-dev/web-ui` for rendered timestamps, `adaptiveTime` / `adaptiveTimeParts` for plain strings, or `shortDateRange` for calendar ranges.',
      rawTimeElement: 'Do not render a raw `<time>` element directly in UI code. Use `<AdaptiveTime>` from `@floway-dev/web-ui` so relative/absolute formatting, shared clock ticks, focus rings, and exact-timestamp tooltips stay consistent.',
    },
  },
  create(context: RuleContext) {
    const webLibNamespaces = new Set<string>();

    return {
      ImportDeclaration(node: AstNode) {
        if ((node.source as AstNode).value !== WEB_LIB_MODULE) return;
        for (const spec of node.specifiers as AstNode[]) {
          if (spec.type === 'ImportSpecifier') {
            const name = importedNameOf(spec);
            if (name !== null && FORBIDDEN_IMPORTS.has(name)) {
              context.report({ node: spec, messageId: 'forbiddenFormatter', data: { name } });
            }
          } else if (spec.type === 'ImportNamespaceSpecifier') {
            const local = spec.local as AstNode;
            if (local.type === 'Identifier' && typeof local.name === 'string') {
              webLibNamespaces.add(local.name);
            }
          }
        }
      },

      ExportNamedDeclaration(node: AstNode) {
        const source = node.source as AstNode | null;
        if (!source || source.value !== WEB_LIB_MODULE) return;
        for (const spec of node.specifiers as AstNode[]) {
          if (spec.type !== 'ExportSpecifier') continue;
          const name = exportedNameOf(spec);
          if (name !== null && FORBIDDEN_IMPORTS.has(name)) {
            context.report({ node: spec, messageId: 'forbiddenFormatter', data: { name } });
          }
        }
      },

      MemberExpression(node: AstNode) {
        if (node.computed === true) return;
        const obj = node.object as AstNode;
        const prop = node.property as AstNode;
        if (
          obj.type === 'Identifier'
          && typeof obj.name === 'string'
          && webLibNamespaces.has(obj.name)
          && prop.type === 'Identifier'
          && typeof prop.name === 'string'
          && FORBIDDEN_IMPORTS.has(prop.name)
        ) {
          context.report({ node, messageId: 'forbiddenFormatter', data: { name: prop.name } });
        }
      },

      JSXOpeningElement(node: AstNode) {
        const name = node.name as AstNode;
        if (name.type === 'JSXIdentifier' && name.name === 'time') {
          context.report({ node, messageId: 'rawTimeElement' });
        }
      },
    };
  },
};
